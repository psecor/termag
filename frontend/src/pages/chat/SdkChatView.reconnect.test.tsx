// @vitest-environment jsdom
// The reconnect-triggered history refetch (useSdkChat): one load for any number
// of reconnects that arrive while one is pending, and none after unmount.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../types';

const mocks = vi.hoisted(() => ({
  history: vi.fn(),
  send: vi.fn(),
  noBoxes: [] as unknown[],
  reconnects: [] as Array<() => void>,
}));

vi.mock('../../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  chatApi: { history: mocks.history, send: mocks.send, reclaim: vi.fn(), interrupt: vi.fn(), openInTerminal: vi.fn(), trust: vi.fn() },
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
// Capture the view's subscriber instead of dropping it, as every other chat
// test's no-op stub does: the refetch is only observable through it.
vi.mock('../../chat/chatEvents', () => ({
  chatEvents: {
    subscribe: () => () => {},
    subscribeReconnect: (fn: () => void) => { mocks.reconnects.push(fn); return () => {}; },
  },
}));
vi.mock('../../chat/ClaudeLoginCard', () => ({ ClaudeLoginCard: () => null }));

import { SdkChatView } from './SdkChatView';

const project = {
  id: 'p1', name: 'web', instanceId: null, repoUrl: null, setupStatus: 'ready', setupError: null, role: 'owner', workflows: [], workstreams: [],
} as unknown as Project;

const history = () => ({
  chatKey: 'p1--main', workstream: 'main', sessionId: 's1', running: false, queued: 0, checkoutReady: true,
  entries: [], turns: [], model: 'opus',
  trust: { trusted: true, reason: 'trusted', mode: 'bypassPermissions' }, canTrust: true,
});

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

function unmount() {
  act(() => root.unmount());
  container.remove();
}

const notify = async () => { await act(async () => { for (const fn of mocks.reconnects) fn(); }); };
const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
// The refetch waits a random 0 to 5 s (RECONNECT_REFETCH_MAX_MS).
const advancePastDelay = async () => { await advance(5000); await flush(); };

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  mocks.reconnects.length = 0;
  mocks.history.mockReset();
  mocks.history.mockResolvedValue(history());
  // setTimeout/clearTimeout alone: a bare useFakeTimers() fakes Intl too
  // (gotcha test-fake-timers-fake-intl).
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  if (container?.isConnected) unmount();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('useSdkChat: the reconnect refetch', () => {
  it('loads the history once for two reconnects while a refetch is already pending', async () => {
    // A known delay, so the two timers would land in separate turns: without
    // the "already pending" guard, the second notification's timer fires after
    // the first has run and buys a second full load.
    const delay = 4000;
    vi.spyOn(Math, 'random').mockReturnValue(delay / 5000);
    await render();
    expect(mocks.reconnects.length).toBeGreaterThan(0);
    expect(mocks.history).toHaveBeenCalledTimes(1); // the mount load

    await notify(); // the first refetch's timer, due at 4000
    await advance(delay - 1000);
    await notify(); // while the first refetch is still pending
    expect(mocks.history).toHaveBeenCalledTimes(1); // the delay has not passed yet

    await advance(1000); // t=4000: the first refetch runs
    expect(mocks.history).toHaveBeenCalledTimes(2);

    // Where the second notification's own timer would have been due (t=7000).
    await advance(10_000);
    expect(mocks.history).toHaveBeenCalledTimes(2);
  });

  it('refetches again for a reconnect after the pending one has run', async () => {
    await render();
    await notify();
    await advancePastDelay();
    await notify();
    await advancePastDelay();
    expect(mocks.history).toHaveBeenCalledTimes(3);
  });

  it('drops a pending refetch when the view unmounts', async () => {
    await render();
    await notify();
    unmount();
    await advancePastDelay();
    expect(mocks.history).toHaveBeenCalledTimes(1); // the mount load alone
  });

  it('drops the old chat\'s pending refetch when the chat switches', async () => {
    // A switch is a remount, not a re-render: ChatRoute keys the view by
    // project and workstream (`ChatRoute.tsx`), so the old instance's cleanup
    // runs and clears its timer, and the new chat gets one mount load.
    const delay = 4000;
    vi.spyOn(Math, 'random').mockReturnValue(delay / 5000);
    await render();
    await notify();

    await act(async () => {
      root.render(<MemoryRouter><SdkChatView key="p1|other" project={project} workstream="other" /></MemoryRouter>);
    });
    await flush();
    expect(mocks.history).toHaveBeenCalledTimes(2); // the old mount and the new one

    await advancePastDelay();
    expect(mocks.history).toHaveBeenCalledTimes(2); // the old chat's refetch never ran
  });
});
