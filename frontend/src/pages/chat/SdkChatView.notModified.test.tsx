// @vitest-environment jsdom
// What a 304 from the chat history does with the view: it keeps exactly what it holds, folds the live
// frames that landed while the request was out, and never lets a 304 stand in for a reply a load has
// to rebuild from (a frame gap). Cursor review on #1969.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../types';

const mocks = vi.hoisted(() => ({
  history: vi.fn(),
  send: vi.fn(),
  calls: [] as Array<string | undefined>,
  subs: [] as Array<(frame: unknown) => void>,
  noBoxes: [] as unknown[],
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
vi.mock('../../chat/chatEvents', () => ({
  chatEvents: { subscribe: (fn: (frame: unknown) => void) => { mocks.subs.push(fn); return () => {}; }, subscribeReconnect: () => () => {} },
}));
vi.mock('../../chat/ClaudeLoginCard', () => ({ ClaudeLoginCard: () => null }));

import { SdkChatView } from './SdkChatView';

const project = {
  id: 'p1', name: 'web', instanceId: null, repoUrl: null, setupStatus: 'ready', setupError: null, role: 'owner', workflows: [], workstreams: [],
} as unknown as Project;

const reply = (o: { checkoutReady?: boolean } = {}) => ({
  chatKey: 'p1--main', workstream: 'main', sessionId: 's1', running: false, queued: 0,
  checkoutReady: o.checkoutReady ?? true,
  entries: [{ type: 'user', uuid: 'u1', message: { role: 'user', content: 'earlier question' } }],
  turns: [], model: 'sonnet', trust: { trusted: true, reason: 'trusted', mode: 'bypassPermissions' }, canTrust: true,
  etag: '"own.agent"',
});

const frame = (seq: number, event: unknown) => ({ projectId: 'p1', workstream: 'main', turnId: 't9', seq, event });
const stopButton = () => document.querySelector('form.chat-composer button[aria-label="Stop"]');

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

const push = async (f: unknown) => { await act(async () => { for (const s of mocks.subs) s(f); }); await flush(); };

// Answer each history call by its position: the first whole, then whatever the test says.
function answers(first: unknown, later: (n: number) => Promise<unknown>) {
  mocks.history.mockImplementation((_p: string, _w: string, opts?: { cursor?: string | null; etag?: string }) => {
    mocks.calls.push(opts?.etag);
    return mocks.calls.length === 1 ? Promise.resolve(first) : later(mocks.calls.length);
  });
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  mocks.subs.length = 0;
  mocks.calls.length = 0;
  mocks.history.mockReset();
  mocks.send.mockReset();
});
afterEach(() => { vi.useRealTimers(); if (container?.isConnected) unmount(); });

describe('SdkChatView: a 304 from the chat history', () => {
  it('folds the frames that land while a polling 304 is out, instead of dropping them', async () => {
    vi.useFakeTimers();
    const held = deferred<unknown>();
    answers(reply({ checkoutReady: false }), () => held.promise);
    await render();
    expect(document.body.textContent).toContain('earlier question');
    // The box is still checking out, so the view polls; the first load carried the ETag it holds.
    expect(mocks.calls).toEqual([undefined]);
    await act(async () => { vi.advanceTimersByTime(2100); });
    await flush();
    expect(mocks.calls).toEqual([undefined, '"own.agent"']);
    // A turn starts while that request is out: it is held back rather than shown.
    await push(frame(1, { type: 'turn-start', text: 'a turn that started mid-poll' }));
    expect(document.body.textContent).not.toContain('a turn that started mid-poll');
    expect(stopButton()).toBeNull();
    // Nothing changed: the view keeps its state, and the held frame lands in it.
    held.resolve({ notModified: true });
    await flush();
    expect(document.body.textContent).toContain('a turn that started mid-poll');
    expect(stopButton()).not.toBeNull();
    expect(mocks.calls).toHaveLength(2);
  });

  it('never answers a frame gap with a 304: the load that repairs it asks whole', async () => {
    answers(reply(), n => Promise.resolve(n === 2 ? reply() : { notModified: true }));
    await render();
    expect(mocks.calls).toEqual([undefined]);
    // seq 5 with no cursor yet: frames went missing, so the view reloads to rebuild the turn.
    await push(frame(5, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'five' }] } }));
    expect(mocks.calls).toEqual([undefined, undefined]);
  });
});
