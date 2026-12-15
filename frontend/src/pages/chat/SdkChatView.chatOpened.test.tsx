// @vitest-environment jsdom
// Every full history load reports a metadata-only chat.opened event, with what
// asked for it and where its time went (docs/agents/observability.md, "Chat loads").
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../types';

const mocks = vi.hoisted(() => ({
  history: vi.fn(),
  earlier: vi.fn(),
  events: vi.fn(),
  reconnect: null as null | (() => void),
  frame: null as null | ((frame: unknown) => void),
  noBoxes: [] as unknown[],
  // The size lookup's answer, or a promise the test resolves itself to say when the lookup landed.
  sizes: null as null | (() => Promise<Record<string, unknown>>),
  // The agents' status feed, for the desktop thread's steps.
  statusMap: {} as Record<string, unknown>,
  // The cold load's preload this test hands the view, as takeHistory would: an answer, and when its request went out.
  preload: null as null | (() => { answer: Promise<unknown>; startedAt: number } | null),
}));

vi.mock('../../observability', async importOriginal => ({
  ...(await importOriginal<typeof import('../../observability')>()),
  recordProductEvent: mocks.events,
  // jsdom keeps no Resource Timing entries: the load's sizes come from the reply unless a test says otherwise.
  resourceTimingSizes: () => (mocks.sizes ? mocks.sizes() : Promise.resolve({})),
}));
vi.mock('../../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  chatApi: { history: mocks.history, earlier: mocks.earlier, send: vi.fn(), reclaim: vi.fn(), interrupt: vi.fn(), openInTerminal: vi.fn(), trust: vi.fn() },
  activityApi: { heartbeat: () => Promise.resolve() },
  visitsApi: { record: () => Promise.resolve() },
}));
vi.mock('../../contexts/ProjectContext', async importOriginal => ({
  ...(await importOriginal<typeof import('../../contexts/ProjectContext')>()),
  useProjects: () => ({ settleProjectClone: vi.fn(), reloadProjects: vi.fn(), statusMap: mocks.statusMap }),
}));
vi.mock('../../services/boxFeed', () => ({
  boxFeed: {
    subscribe: () => () => {},
    getSnapshot: () => mocks.noBoxes,
    hasLoaded: () => true,
    isGone: () => false,
    lookFor: () => {},
  },
}));
vi.mock('../../chat/chatEvents', () => ({
  chatEvents: {
    subscribe: (l: (frame: unknown) => void) => { mocks.frame = l; return () => {}; },
    subscribeReconnect: (l: () => void) => { mocks.reconnect = l; return () => {}; },
  },
}));
vi.mock('../../chat/chatHistoryPreload', async importOriginal => ({
  ...(await importOriginal<typeof import('../../chat/chatHistoryPreload')>()),
  takeHistory: () => (mocks.preload ? mocks.preload() : null),
}));
vi.mock('../../chat/ClaudeLoginCard', () => ({ ClaudeLoginCard: () => null }));

import { SdkChatView } from './SdkChatView';

const project = {
  id: 'p1', name: 'web', instanceId: null, repoUrl: null, setupStatus: 'ready', setupError: null, role: 'owner', workflows: [], workstreams: [],
} as unknown as Project;

const entries = [
  { uuid: 'u2', type: 'user', message: { role: 'user', content: 'what is in the readme?' } },
  { uuid: 'u3', type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'It explains how to run the stack.' }] } },
];
const history = {
  chatKey: 'p1--main', workstream: 'main', sessionId: 's1', running: false, queued: 0, liveInput: false, parked: false, turn: null,
  checkoutReady: true, sendsLive: true, imageInput: false, stopsTurn: false,
  entries, turns: [], model: 'sonnet', bytesRead: 8192, bytesKept: 3000,
};

let root: Root;
let container: HTMLDivElement;

async function flush() {
  await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
}

/** The report waits for the frame that draws the transcript, then for the sizes' lookup. */
async function report() {
  await act(async () => { await new Promise(r => requestAnimationFrame(() => r(null))); });
  await flush();
}

async function render() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<MemoryRouter><SdkChatView project={project} workstream="main" /></MemoryRouter>);
  });
  await flush();
  await report();
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  sessionStorage.clear();
  mocks.history.mockReset();
  mocks.history.mockResolvedValue(history);
  mocks.earlier.mockReset();
  mocks.events.mockReset();
  mocks.reconnect = null;
  mocks.frame = null;
  mocks.sizes = null;
  mocks.statusMap = {};
  mocks.preload = null;
});

afterEach(() => {
  if (container?.isConnected) {
    act(() => root.unmount());
    container.remove();
  }
});

describe('chat.opened', () => {
  it('reports an open by its counts and timings, never the transcript', async () => {
    await render();
    expect(mocks.events).toHaveBeenCalledTimes(1);
    const [name, attrs] = mocks.events.mock.calls[0];
    expect(name).toBe('chat.opened');
    expect(attrs).toEqual({
      reason: 'open', msToTranscript: expect.any(Number), msFetch: expect.any(Number), msFold: expect.any(Number),
      // Resource Timing had no entry, so the box's kept JSONL bytes stand in.
      entries: 2, bytes: 3000,
    });
    expect(JSON.stringify(attrs)).not.toContain('readme');
  });

  it('says a load inherited the cold page load\'s preload, and times it from where that request went out', async () => {
    // The route asked for this before the view existed: the answer is already
    // here, but the fetch's time (and the load's) starts back there.
    mocks.preload = () => ({ answer: Promise.resolve(history), startedAt: performance.now() - 1000 });
    await render();
    expect(mocks.history).not.toHaveBeenCalled();
    const attrs = mocks.events.mock.calls[0][1];
    expect(attrs).toMatchObject({ reason: 'open', preloaded: true });
    expect(attrs.msFetch).toBeGreaterThanOrEqual(1000);
    expect(attrs.msToTranscript).toBeGreaterThanOrEqual(1000);
  });

  it('names the trigger: a reconnect is its own reason, not an open', async () => {
    // The refetch waits a random 0 to 5 s (reconnectRefetchDelayMs): pin the
    // draw to 0 so the load this test is about follows the notification at once.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      await render();
      await act(async () => { mocks.reconnect?.(); });
      await act(async () => { await new Promise(r => setTimeout(r, 0)); });
      await flush();
      await report();
      expect(mocks.events.mock.calls.map(c => c[1].reason)).toEqual(['open', 'reconnect']);
    } finally {
      random.mockRestore();
    }
  });

  it('names a frame gap its own reason, and the next load is a poll again', async () => {
    await render();
    // The history loaded with no running turn, so cursor.seq is 0: this frame skipped 1.
    await act(async () => { mocks.frame?.({ projectId: 'p1', workstream: 'main', turnId: 't1', seq: 2, event: { type: 'assistant' } }); });
    await flush();
    await report();
    expect(mocks.events.mock.calls.map(c => c[1].reason)).toEqual(['open', 'gap']);
  });

  it('measures the frame, not the size lookup that resolves after it, and forwards its sizes', async () => {
    let resolveSizes: (sizes: Record<string, unknown>) => void = () => {};
    mocks.sizes = () => new Promise(resolve => { resolveSizes = resolve; });
    const before = performance.now();
    await render();
    // The lookup is still out; the event has not been reported yet.
    expect(mocks.events).not.toHaveBeenCalled();
    const frameAt = performance.now();
    await act(async () => {
      await new Promise(r => setTimeout(r, 100));
      resolveSizes({ transferBytes: 4300, encodedBytes: 4096, decodedBytes: 9000, fromCache: false });
    });
    await flush();
    const attrs = mocks.events.mock.calls[0][1];
    // msToTranscript is measured at the frame: the load started after `before`, drew no later than `frameAt`,
    // and the lookup landing 100 ms later must not extend it.
    expect(attrs.msToTranscript).toBeLessThanOrEqual(frameAt - before);
    expect(attrs).toMatchObject({ bytes: 9000, transferBytes: 4300, encodedBytes: 4096, fromCache: false });
  });

  it('counts the reply\'s entries, not the older pages joined onto the screen', async () => {
    mocks.history.mockResolvedValue({ ...history, more: true });
    mocks.earlier.mockResolvedValue({ entries: [{ uuid: 'u1', type: 'user', message: { role: 'user', content: 'older' } }], done: true, cursor: 'c1' });
    await render();
    const earlier = container.querySelector<HTMLButtonElement>('.chat-earlier');
    expect(earlier?.textContent).toBe('Show earlier messages');
    await act(async () => { earlier?.click(); });
    await flush();
    await report();
    // The first load is the open, the page's own reload (setPoll) is a poll. Its entries stay the reply's two,
    // which is what the server span records, though three are on screen.
    expect(mocks.events.mock.calls.map(c => [c[1].reason, c[1].entries])).toEqual([['open', 2], ['poll', 2]]);
  });

  it('reports a load a gap frame makes refetch at once, and calls the refetch a gap', async () => {
    let finish: (h: unknown) => void = () => {};
    mocks.history.mockReset();
    mocks.history.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const running = {
      ...history, running: true,
      turn: { turnId: 't1', events: [{ seq: 1, event: { type: 'turn-start', text: 'what is in the readme?' } }] },
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(<MemoryRouter><SdkChatView project={project} workstream="main" /></MemoryRouter>);
    });
    await flush();
    // A frame is lost while the load is out (the turn's cursor is at 1 and this is 3): the load is followed by a refetch.
    await act(async () => { mocks.frame?.({ projectId: 'p1', workstream: 'main', turnId: 't1', seq: 3, event: { type: 'assistant' } }); });
    await act(async () => { finish(running); });
    await flush();
    await report();
    await report();
    // The load drew and is reported even though the gap's refetch replaced the effect before its frame.
    expect(mocks.events.mock.calls.map(c => [c[1].reason, c[1].entries])).toEqual([['open', 2], ['gap', 2]]);
  });

  it('names a desktop thread step its own reason', async () => {
    vi.useFakeTimers();
    try {
      // A desktop thread running this chat's turn: its steps write the session file, so each one reads history again.
      const key = '|-web-agent';
      mocks.statusMap = { [key]: { status: 'working', source: 't3:thread', updatedAt: 'A' } };
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      const view = () => <MemoryRouter><SdkChatView project={project} workstream="main" /></MemoryRouter>;
      await act(async () => { root.render(view()); });
      await flush();
      // The step the chat opened with is what its first load read; a new one is the desktop's reload.
      mocks.statusMap = { [key]: { status: 'working', source: 't3:thread', updatedAt: 'B' } };
      await act(async () => { root.render(view()); });
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      await flush();
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      await flush();
      expect(mocks.events.mock.calls.map(c => c[1].reason)).toEqual(['open', 'desktop']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('records a failed load with its outcome and code, and a setup retry as a retry', async () => {
    vi.useFakeTimers();
    try {
      const failure = { response: { data: { code: 'setup', error: 'Setting up the box' } } };
      mocks.history.mockReset();
      mocks.history.mockRejectedValue(failure);
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => {
        root.render(<MemoryRouter><SdkChatView project={project} workstream="main" /></MemoryRouter>);
      });
      await flush();
      // Still setting up, so the 2 s poll asks again: the second ask is a retry, not a poll.
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      await flush();
      const calls = mocks.events.mock.calls.map(c => c[1]);
      expect(calls[0]).toMatchObject({ reason: 'open', outcome: 'error', code: 'setup', msFetch: expect.any(Number) });
      expect(calls[1]).toMatchObject({ reason: 'retry', outcome: 'error', code: 'setup' });
    } finally {
      vi.useRealTimers();
    }
  });
});
