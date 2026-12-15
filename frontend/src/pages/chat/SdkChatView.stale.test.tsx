// @vitest-environment jsdom
// The stale-turn check (pages/chat/useSdkChat.ts): a running chat that has sent
// no frame for a while asks the box ONLY whether the turn is still running
// (chatApi.turnStatus, routes/chat.ts chatStatusFor) and settles a turn-end it
// missed — it does not refetch the whole history for that.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../types';

const mocks = vi.hoisted(() => ({
  history: vi.fn(),
  turnStatus: vi.fn(),
  // One array, not a fresh one per snapshot: useSyncExternalStore compares it by identity.
  noBoxes: [] as unknown[],
  // The view's live-frame listener, so a test can deliver frames while the clock moves.
  frameSubs: [] as Array<(frame: unknown) => void>,
}));

vi.mock('../../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  chatApi: {
    history: mocks.history, turnStatus: mocks.turnStatus, send: vi.fn(),
    reclaim: vi.fn(), interrupt: vi.fn(), openInTerminal: vi.fn(), trust: vi.fn(),
  },
  activityApi: { heartbeat: () => Promise.resolve() },
  visitsApi: { record: () => Promise.resolve() },
}));
vi.mock('../../contexts/ProjectContext', async importOriginal => ({
  ...(await importOriginal<typeof import('../../contexts/ProjectContext')>()),
  useProjects: () => ({ settleProjectClone: vi.fn(), reloadProjects: vi.fn() }),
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
    subscribe: (fn: (frame: unknown) => void) => {
      mocks.frameSubs.push(fn);
      return () => { mocks.frameSubs.splice(mocks.frameSubs.indexOf(fn), 1); };
    },
    subscribeReconnect: () => () => {},
  },
}));
vi.mock('../../chat/ClaudeLoginCard', () => ({ ClaudeLoginCard: () => null }));

import { SdkChatView } from './SdkChatView';

const project = {
  id: 'p1', name: 'web', instanceId: null, repoUrl: null, setupStatus: 'ready', setupError: null, role: 'owner', workflows: [], workstreams: [],
} as unknown as Project;

const runningHistory = {
  chatKey: 'p1--main', workstream: 'main', sessionId: 's1', running: true, queued: 0, checkoutReady: true,
  entries: [{ type: 'user', message: { role: 'user', content: 'explain the build' } }], turns: [], model: 'sonnet',
  trust: { trusted: true, reason: 'trusted', mode: 'bypassPermissions' }, canTrust: true,
};

let root: Root;
let container: HTMLDivElement;

async function flush() {
  await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
}

async function render() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<MemoryRouter><SdkChatView project={project} workstream="main" /></MemoryRouter>);
  });
  await flush();
}

const actions = () => [...document.querySelectorAll('form.chat-composer .chat-compose-actions > button:not(.chat-feedback-btn), form.chat-composer .chat-compose-actions > .chat-compose-end > button')].map(b => b.getAttribute('aria-label'));
// The chat's model takes text files, which ride in the message text: the attach control is offered whether a turn is
// running or not, and only its enabling tracks a send (Cursor on #2837). It is what these action lists add to Stop.
const ATTACH = 'Attach files';

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  sessionStorage.clear();
  mocks.history.mockReset();
  mocks.turnStatus.mockReset();
  mocks.frameSubs.length = 0;
  // The interval and the gap it measures both move with the clock.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(new Date('2026-11-17T12:00:00Z'));
});

afterEach(() => {
  if (container?.isConnected) {
    act(() => root.unmount());
    container.remove();
  }
  vi.useRealTimers();
});

describe('a running chat with no frames', () => {
  it('asks only whether the turn is running, and does not refetch the history', async () => {
    mocks.history.mockResolvedValue(runningHistory);
    mocks.turnStatus.mockResolvedValue({ running: true });
    await render();
    expect(actions()).toEqual([ATTACH, 'Stop']);
    expect(mocks.history).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(31_000); });
    await flush();
    expect(mocks.turnStatus).toHaveBeenCalledWith('p1', 'main');
    // Nothing to settle: the transcript is not read again for the check.
    expect(mocks.history).toHaveBeenCalledTimes(1);
    expect(actions()).toEqual([ATTACH, 'Stop']);
  });

  it('settles a turn-end the view missed when the box says the turn is not running', async () => {
    mocks.history.mockResolvedValue(runningHistory);
    mocks.turnStatus.mockResolvedValue({ running: false });
    await render();
    expect(actions()).toEqual([ATTACH, 'Stop']);
    await act(async () => { vi.advanceTimersByTime(31_000); });
    await flush();
    // The turn-end frame's own effect: the caret stops, Stop goes, no history read.
    expect(mocks.turnStatus).toHaveBeenCalledTimes(1);
    expect(mocks.history).toHaveBeenCalledTimes(1);
    expect(actions()).toEqual([ATTACH]);
  });

  it('a check that fails waits for the next interval instead of settling the turn', async () => {
    mocks.history.mockResolvedValue(runningHistory);
    mocks.turnStatus.mockRejectedValueOnce(new Error('box away')).mockResolvedValue({ running: true });
    await render();
    await act(async () => { vi.advanceTimersByTime(31_000); });
    await flush();
    // The failed check answered nothing, so the turn is left alone…
    expect(mocks.turnStatus).toHaveBeenCalledTimes(1);
    // …and a real failure is not a missing route: only the load read the history.
    expect(mocks.history).toHaveBeenCalledTimes(1);
    expect(actions()).toEqual([ATTACH, 'Stop']);
    // …and the next interval asks again (one tick past the gap it just measured).
    await act(async () => { vi.advanceTimersByTime(16_000); });
    await flush();
    expect(mocks.turnStatus).toHaveBeenCalledTimes(2);
    expect(actions()).toEqual([ATTACH, 'Stop']);
  });

  it('falls back to the history when the orchestrator has no chat/status route', async () => {
    // A tab on this bundle against a server from before the route (a rollback,
    // or the old process still serving a deploy): 404, and the history answers.
    mocks.history.mockResolvedValueOnce(runningHistory).mockResolvedValue({ ...runningHistory, running: false });
    mocks.turnStatus.mockRejectedValue(Object.assign(new Error('Not Found'), { response: { status: 404 } }));
    await render();
    expect(actions()).toEqual([ATTACH, 'Stop']);
    await act(async () => { vi.advanceTimersByTime(31_000); });
    await flush();
    // The history's `running` settled the missed turn-end, as the check did before.
    expect(mocks.turnStatus).toHaveBeenCalledTimes(1);
    expect(mocks.history).toHaveBeenCalledTimes(2);
    expect(actions()).toEqual([ATTACH]);
  });

  it('asks the history, not the missing route, on every later check', async () => {
    mocks.history.mockResolvedValue(runningHistory);
    mocks.turnStatus.mockRejectedValue(Object.assign(new Error('Not Found'), { response: { status: 404 } }));
    await render();
    await act(async () => { vi.advanceTimersByTime(31_000); });
    await flush();
    expect(mocks.turnStatus).toHaveBeenCalledTimes(1);
    expect(mocks.history).toHaveBeenCalledTimes(2);
    // The route is remembered as missing for the rest of the view, not asked
    // every tick: a server without it costs one history read per tick.
    await act(async () => { vi.advanceTimersByTime(16_000); });
    await flush();
    expect(mocks.turnStatus).toHaveBeenCalledTimes(1);
    expect(mocks.history).toHaveBeenCalledTimes(3);
    await act(async () => { vi.advanceTimersByTime(16_000); });
    await flush();
    expect(mocks.turnStatus).toHaveBeenCalledTimes(1);
    expect(mocks.history).toHaveBeenCalledTimes(4);
    expect(actions()).toEqual([ATTACH, 'Stop']);
  });

  it('does not stack checks when one is still out', async () => {
    mocks.history.mockResolvedValue(runningHistory);
    let resolveStatus: (v: { running: boolean }) => void = () => {};
    mocks.turnStatus.mockImplementation(() => new Promise(resolve => { resolveStatus = resolve; }));
    await render();
    // The first check is out; the next interval must not send another.
    await act(async () => { vi.advanceTimersByTime(31_000); });
    await flush();
    expect(mocks.turnStatus).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(16_000); });
    await flush();
    expect(mocks.turnStatus).toHaveBeenCalledTimes(1);
    // Once it answers, the interval asks again.
    await act(async () => { resolveStatus({ running: true }); });
    await flush();
    await act(async () => { vi.advanceTimersByTime(16_000); });
    await flush();
    expect(mocks.turnStatus).toHaveBeenCalledTimes(2);
    expect(actions()).toEqual([ATTACH, 'Stop']);
  });

  it('asks nothing while frames keep arriving', async () => {
    mocks.history.mockResolvedValue(runningHistory);
    mocks.turnStatus.mockResolvedValue({ running: true });
    await render();
    // A frame every 10 s across interval ticks (15 s apart, and a 15 s gap to
    // measure): each tick sees the stream alive and asks nothing.
    expect(mocks.frameSubs.length).toBeGreaterThan(0);
    for (let i = 0; i < 5; i++) {
      await act(async () => { vi.advanceTimersByTime(10_000); });
      act(() => mocks.frameSubs.forEach(fn => fn({ type: 'chat', projectId: 'p1', workstream: 'main', turnId: null, event: { type: 'ping' } })));
      await flush();
    }
    // 50 s of clock, three interval ticks, and the check never ran.
    expect(mocks.turnStatus).not.toHaveBeenCalled();
    expect(mocks.history).toHaveBeenCalledTimes(1);
  });
});
