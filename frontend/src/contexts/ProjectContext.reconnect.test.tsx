// @vitest-environment jsdom
// The status socket's first open is not a reconnect: nothing was missed while
// it was down, so the chat view must not be told to refetch (it loads its
// history on mount). A later open is one, and must notify. And after a deploy's
// drain close the socket redials quickly, so the replacement process's start-up
// warm-up does not cost each tab a further 3 s.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ user: { id: 'u1' } }));

// One user object for every call: the provider's effects depend on `user`, and
// a fresh object per render would re-run them on every render.
vi.mock('./AuthContext', () => ({ useAuth: () => ({ user: mocks.user }) }));
vi.mock('../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/api')>()),
  projectsApi: { list: () => Promise.resolve([]), retryClone: vi.fn(), startEmpty: vi.fn() },
  visitsApi: { record: vi.fn() },
}));
vi.mock('../flags', () => ({ FLAGS: { cloudSessions: 'cloud-sessions' }, useFlag: () => false }));

import { ProjectProvider } from './ProjectContext';
import { chatEvents } from '../chat/chatEvents';
import { connectionTracker } from '../utils/connectionTracker';
import { DRAIN_CLOSE_CODE, STATUS_RECONNECT_MS } from '../utils/connection';

// The provider's socket, as the browser would hand it to it.
class FakeSocket {
  static instances: FakeSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(public url: string) { FakeSocket.instances.push(this); }
  close(): void { this.closed = true; }
}

let root: Root;
let container: HTMLDivElement;
let notified = 0;
let unsubscribe: () => void;

async function flush() {
  await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
}

const tree = () => <MemoryRouter><ProjectProvider><div /></ProjectProvider></MemoryRouter>;

async function render() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(tree());
  });
  await flush();
}

const open = async (ws: FakeSocket) => { await act(async () => { ws.onopen?.(); }); };

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  FakeSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeSocket);
  mocks.user = { id: 'u1' };
  notified = 0;
  unsubscribe = chatEvents.subscribeReconnect(() => { notified += 1; });
});

afterEach(() => {
  unsubscribe();
  if (container?.isConnected) act(() => root.unmount());
  container?.remove();
  vi.unstubAllGlobals();
});

describe('ProjectProvider status socket: notifyReconnect', () => {
  it('does not notify on the socket\'s first open, so a fresh chat open loads its history once', async () => {
    await render();
    expect(FakeSocket.instances).toHaveLength(1);
    await open(FakeSocket.instances[0]);
    expect(notified).toBe(0);
  });

  it('notifies on a later open, because frames may have been missed while it was down', async () => {
    await render();
    await open(FakeSocket.instances[0]);
    // A close, then the tab's "Retry now" (ConnectionProvider's
    // connectionTracker.reconnectNow), which redials without the delay.
    await act(async () => { FakeSocket.instances[0].onclose?.({ code: 1006 }); });
    await act(async () => { connectionTracker.reconnectNow(); });
    expect(FakeSocket.instances).toHaveLength(2);
    await open(FakeSocket.instances[1]);
    expect(notified).toBe(1);
  });

  it('notifies when a new user re-runs the effect and its new socket opens', async () => {
    await render();
    await open(FakeSocket.instances[0]);
    expect(notified).toBe(0);

    // A preference save (or a nudge dismissed) answers with a new user object,
    // which re-runs the socket effect. Its new socket's open is a reconnect:
    // pushes may have been missed in the gap. Exactly once, not per effect re-run.
    mocks.user = { id: 'u2' };
    await act(async () => { root.render(tree()); });
    await flush();
    expect(FakeSocket.instances).toHaveLength(2);
    await open(FakeSocket.instances[1]);
    expect(notified).toBe(1);
  });
});

describe('ProjectProvider status socket: redial timing after a deploy', () => {
  const close = async (ws: FakeSocket, code: number) => {
    await act(async () => { ws.onclose?.({ code }); });
  };
  const advance = async (ms: number) => {
    await act(async () => { vi.advanceTimersByTime(ms); });
  };

  it('redials quickly after a drain close, so the warm-up does not cost a 3 s wait', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await render();
      await open(FakeSocket.instances[0]);
      // A deploy: the draining process closes every tab's socket with 4503 while
      // the replacement warms up and has not called listen yet.
      await close(FakeSocket.instances[0], DRAIN_CLOSE_CODE);
      expect(FakeSocket.instances).toHaveLength(1);
      await advance(749);
      expect(FakeSocket.instances).toHaveLength(2);

      // That redial was refused, so the next one is quick too rather than the
      // full 3 s that used to put the socket (and its refetch) past the warm-up.
      await close(FakeSocket.instances[1], 1006);
      await advance(1000);
      expect(FakeSocket.instances).toHaveLength(3);

      // The replacement is ready; an ordinary close after a successful open
      // still waits the usual delay.
      await open(FakeSocket.instances[2]);
      await close(FakeSocket.instances[2], 1006);
      await advance(STATUS_RECONNECT_MS - 1);
      expect(FakeSocket.instances).toHaveLength(3);
      await advance(1);
      expect(FakeSocket.instances).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });
});
