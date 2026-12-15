// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../types';

const mocks = vi.hoisted(() => ({ history: vi.fn(), earlier: vi.fn(), send: vi.fn(), noBoxes: [] as unknown[], reconnects: [] as Array<() => void> }));

vi.mock('../../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  chatApi: { history: mocks.history, earlier: mocks.earlier, send: mocks.send, reclaim: vi.fn(), interrupt: vi.fn(), openInTerminal: vi.fn(), trust: vi.fn() },
  activityApi: { heartbeat: () => Promise.resolve() },
  visitsApi: { record: () => Promise.resolve() },
}));
vi.mock('../../contexts/ProjectContext', async importOriginal => ({
  ...(await importOriginal<typeof import('../../contexts/ProjectContext')>()),
  useProjects: () => ({ settleProjectClone: vi.fn(), reloadProjects: vi.fn() }),
}));
vi.mock('../../services/boxFeed', () => ({
  boxFeed: { subscribe: () => () => {}, getSnapshot: () => mocks.noBoxes, hasLoaded: () => true, isGone: () => false, lookFor: () => {} },
}));
vi.mock('../../chat/chatEvents', () => ({
  chatEvents: { subscribe: () => () => {}, subscribeReconnect: (fn: () => void) => { mocks.reconnects.push(fn); return () => {}; } },
}));
vi.mock('../../chat/ClaudeLoginCard', () => ({ ClaudeLoginCard: () => null }));
vi.mock('../../chat/Markdown', () => ({ Markdown: ({ text }: { text: string }) => <div>{text}</div> }));

import { SdkChatView } from './SdkChatView';
import { forgetSnapshots } from '../../chat/chatSnapshot';

const project = {
  id: 'p1', name: 'web', instanceId: null, repoUrl: null, setupStatus: 'ready', setupError: null, role: 'owner', workflows: [], workstreams: [],
} as unknown as Project;

const q = (n: string) => ({ type: 'user', uuid: `u-${n}`, message: { role: 'user', content: n } });
const a = (n: string) => ({ type: 'assistant', message: { id: `m-${n}`, role: 'assistant', content: [{ type: 'text', text: `answer ${n}` }] } });
// An assistant entry with a uuid, so it can be the first entry older pages join before.
const au = (n: number) => ({ type: 'assistant', uuid: `a-${n}`, message: { id: `m-${n}`, role: 'assistant', content: [{ type: 'text', text: `answer ${n}` }] } });
const history = (extra: object) => ({
  chatKey: 'p1--main', workstream: 'main', sessionId: 's1', running: false, queued: 0, checkoutReady: true,
  entries: [], turns: [], model: 'sonnet', trust: { trusted: true, reason: 'trusted', mode: 'bypassPermissions' }, canTrust: true,
  ...extra,
});

let root: Root;
let container: HTMLDivElement;

// The box's answers, in order; the last one repeats for any further load.
function answerWith(...responses: object[]) {
  let i = 0;
  mocks.history.mockImplementation(async () => responses[Math.min(i++, responses.length - 1)]);
}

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

const questions = () => [...document.querySelectorAll('.sdk-user-bubble')].map(b => b.textContent);

// The status socket reopening is one of the refetch triggers: it reloads the history, after the random 0 to 5 s
// delay that spreads a deploy's reconnects (RECONNECT_REFETCH_MAX_MS).
async function refetch() {
  await act(async () => { for (const fn of mocks.reconnects) fn(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  await flush();
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  sessionStorage.clear();
  // The kept transcript outlives a view within a test file, so one test's chat would be restored into the next.
  forgetSnapshots();
  mocks.reconnects.length = 0;
  mocks.history.mockReset();
  mocks.earlier.mockReset();
  mocks.earlier.mockResolvedValue({ entries: [], done: true });
  mocks.send.mockReset();
  mocks.send.mockResolvedValue({ queued: false, turnId: 't1' });
  // setTimeout/clearTimeout alone: a bare useFakeTimers() fakes Intl too
  // (gotcha test-fake-timers-fake-intl).
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  if (container?.isConnected) { act(() => root.unmount()); container.remove(); }
  vi.useRealTimers();
});

describe('SdkChatView delta refetch', () => {
  it('opens with a whole read, then refetches from the cursor it answered with and appends the delta', async () => {
    answerWith(
      history({ entries: [q('one'), a('one')], cursor: 'v1:s1:100:aa:bb:cc' }),
      history({ entries: [q('two')], cursor: 'v1:s1:160:dd:bb:cc', delta: true }),
    );
    await render();
    expect(questions()).toEqual(['one']);
    expect(mocks.history.mock.calls[0]).toEqual(['p1', 'main']);

    await refetch();
    expect(mocks.history.mock.calls[1]).toEqual(['p1', 'main', { cursor: 'v1:s1:100:aa:bb:cc' }]);
    expect(questions()).toEqual(['one', 'two']);
  });

  it('takes a whole read when the box no longer knows the cursor, replacing what it had', async () => {
    answerWith(
      history({ entries: [q('one'), a('one')], cursor: 'v1:s1:100:aa:bb:cc' }),
      // A new session, a compaction, a rewrite: the box answers whole, with a fresh cursor.
      history({ entries: [q('one'), q('rewritten'), a('rewritten')], cursor: 'v1:s2:80:ee:bb:cc' }),
    );
    await render();
    await refetch();
    expect(questions()[0]).toBe('one');
    expect(questions()).toContain('rewritten');
  });

  it('drops a cursor when the box sends none (an older agent), so the next refetch is whole again', async () => {
    answerWith(
      history({ entries: [q('one')], cursor: 'v1:s1:100:aa:bb:cc' }),
      history({ entries: [q('one'), q('two')] }),
      history({ entries: [q('one'), q('two'), q('three')], cursor: 'v1:s1:200:aa:bb:cc' }),
    );
    await render();
    await refetch();
    expect(mocks.history.mock.calls[1]).toEqual(['p1', 'main', { cursor: 'v1:s1:100:aa:bb:cc' }]);
    await refetch();
    expect(mocks.history.mock.calls[2]).toEqual(['p1', 'main']);
    expect(questions()).toEqual(['one', 'two', 'three']);
  });

  it('offers the older history once a delta over the cap drops entries, even when the open said more: false', async () => {
    // A full snapshot: 600 entries, no older lines at the open.
    const filler = Array.from({ length: 600 }, (_, i) => au(i));
    answerWith(
      history({ entries: filler, more: false, cursor: 'v1:s1:9000:aa:bb:cc', pagesEarlier: true }),
      // A refetch appends one more; the client's cap drops the oldest, so older lines now exist to page back in.
      history({ entries: [q('new')], more: false, delta: true, cursor: 'v1:s1:9600:dd:bb:cc', pagesEarlier: true }),
    );
    await render();
    expect(container.querySelector('.chat-earlier')).toBeNull();
    await refetch();
    expect(container.querySelector('.chat-earlier')?.textContent).toBe('Show earlier messages');
  });

  it('offers no older history when the engine cannot page it, even when a delta cuts', async () => {
    const filler = Array.from({ length: 600 }, (_, i) => au(i));
    answerWith(
      history({ entries: filler, more: false, cursor: 'v1:s1:9000:aa:bb:cc', pagesEarlier: false }),
      // pi, Cursor and Devin: chatApi.earlier would answer an empty completed page.
      history({ entries: [q('new')], more: false, delta: true, cursor: 'v1:s1:9600:dd:bb:cc', pagesEarlier: false }),
    );
    await render();
    await refetch();
    expect(container.querySelector('.chat-earlier')).toBeNull();
  });

  it('offers no older history once the pages reached the beginning, even when a later delta cuts', async () => {
    const filler = Array.from({ length: 600 }, (_, i) => au(i));
    mocks.earlier.mockResolvedValue({ entries: [q('older')], done: true });
    answerWith(
      history({ entries: filler, more: false, cursor: 'v1:s1:9000:aa:bb:cc', pagesEarlier: true }),
      // A capped delta: the oldest entry leaves the snapshot, so paging is offered.
      history({ entries: [q('new')], more: false, delta: true, cursor: 'v1:s1:9600:dd:bb:cc', pagesEarlier: true }),
      // The page it asks for joins the head and says it reached the beginning; the load it lands with.
      history({ entries: [], more: false, delta: true, cursor: 'v1:s1:9600:dd:bb:cc', pagesEarlier: true }),
      // A later capped delta: its dropped entry is in the pages already carried, so nothing is left to fetch.
      history({ entries: [q('newer')], more: false, delta: true, cursor: 'v1:s1:9800:ee:bb:cc', pagesEarlier: true }),
    );
    await render();
    await refetch();
    const button = container.querySelector('.chat-earlier') as HTMLButtonElement | null;
    expect(button?.textContent).toBe('Show earlier messages');
    await act(async () => { button!.click(); });
    await flush();
    expect(mocks.earlier).toHaveBeenCalledWith('p1', 'main', 'a-1', undefined);
    expect(container.querySelector('.chat-earlier')).toBeNull();
    await refetch();
    expect(container.querySelector('.chat-earlier')).toBeNull();
  });

  it('a restored chat sends no cursor from the load that filled its snapshot: its revalidation is whole', async () => {
    answerWith(history({ entries: [q('one')], cursor: 'v1:s1:100:aa:bb:cc' }));
    await render();
    expect(mocks.history.mock.calls[0]).toEqual(['p1', 'main']);
    // What this open draws is kept for the next one (chat/chatSnapshot.ts), cursor and all the load it came from.
    act(() => root.unmount());
    container.remove();
    mocks.history.mockClear();
    mocks.history.mockImplementation(async () => history({ entries: [q('one'), a('one')], cursor: 'v1:s1:200:aa:bb:cc' }));

    await render();
    // The kept transcript is drawn at once, and the load that revalidates it sends no cursor: the snapshot's
    // transcript is not the one a cursor from this view's last load counts bytes in.
    expect(questions()).toEqual(['one']);
    expect(mocks.history.mock.calls[0]).toEqual(['p1', 'main']);
    // That whole read's cursor is the one the following refetch delta reads from.
    mocks.history.mockImplementation(async () => history({ entries: [q('two')], cursor: 'v1:s1:260:dd:bb:cc', delta: true }));
    await refetch();
    expect(mocks.history.mock.calls[1]).toEqual(['p1', 'main', { cursor: 'v1:s1:200:aa:bb:cc' }]);
    expect(questions()).toEqual(['one', 'two']);
  });
});
