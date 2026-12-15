// @vitest-environment jsdom
// A switch back to a chat this tab just showed draws its transcript at once
// and revalidates it (chat/chatSnapshot.ts, stale-while-revalidate), instead
// of an empty chat and a skeleton until the box's history answers.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../types';

// A stable snapshot: React re-renders forever on a new array each call.
const NO_BOXES: unknown[] = [];

const mocks = vi.hoisted(() => ({
  history: vi.fn(), send: vi.fn(), drop: vi.fn(), earlier: vi.fn(),
  // The size lookup's answer; jsdom reports no Resource Timing entries, so by default there is none.
  sizes: null as null | (() => Promise<Record<string, unknown>>),
}));

vi.mock('../../observability', async importOriginal => ({
  ...(await importOriginal<typeof import('../../observability')>()),
  recordProductEvent: () => {},
  resourceTimingSizes: () => (mocks.sizes ? mocks.sizes() : Promise.resolve({})),
}));
vi.mock('../../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  chatApi: { history: mocks.history, send: mocks.send, earlier: mocks.earlier, reclaim: vi.fn(), interrupt: vi.fn(), openInTerminal: vi.fn(), trust: vi.fn(), context: vi.fn() },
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
    getSnapshot: () => NO_BOXES,
    hasLoaded: () => true,
    isGone: () => false,
    lookFor: () => {},
  },
}));
vi.mock('../../chat/chatHistoryPreload', async importOriginal => ({
  ...(await importOriginal<typeof import('../../chat/chatHistoryPreload')>()),
  dropPreload: mocks.drop,
}));
vi.mock('../../chat/chatEvents', () => ({
  chatEvents: { subscribe: () => () => {}, subscribeReconnect: () => () => {} },
}));
vi.mock('../../chat/ClaudeLoginCard', () => ({ ClaudeLoginCard: () => null }));
vi.mock('../../launchpad/sprite', () => ({ ensureLaunchPadSprite: () => Promise.resolve() }));

// React Aria's popover reads a CSP nonce through CSS.escape, which jsdom lacks.
const css = globalThis as { CSS?: { escape?: (s: string) => string } };
css.CSS ??= {};
css.CSS.escape ??= (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, c => `\\${c}`);

import { SdkChatView } from './SdkChatView';
import { SNAPSHOT_BYTES, forgetSnapshots, rememberedSnapshot } from '../../chat/chatSnapshot';
import { SETTLED_EVENT } from '../../chat/useQueuedMessage';
import { openStartGate, readStoredOpen } from '../../chat/storedOpen';

const project = {
  id: 'p1', name: 'web', instanceId: null, repoUrl: null, setupStatus: 'ready', setupError: null, role: 'owner', workflows: [], workstreams: [],
} as unknown as Project;

const said = (uuid: string, text: string) => ({ type: 'user', uuid, message: { role: 'user', content: text } });
const history = (entries: unknown[]) => ({
  chatKey: 'p1--main', workstream: 'main', sessionId: 's1', running: false, queued: 0, checkoutReady: true,
  entries, turns: [], model: 'sonnet', trust: { trusted: true, reason: 'trusted', mode: 'bypassPermissions' }, canTrust: true,
});

let root: Root;
let container: HTMLDivElement;
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });

/** As ChatRoute does it: keyed by chat, so a switch is a remount (the initial-state restore path). */
async function show(workstream: string) {
  if (!root) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => { root.render(<MemoryRouter><SdkChatView key={workstream} project={project} workstream={workstream} /></MemoryRouter>); });
  await flush();
}

/** The file view's path: the same element position, so the hook's reset effect switches chats in place. */
async function showInPlace(workstream: string) {
  if (!root) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => { root.render(<MemoryRouter><SdkChatView project={project} workstream={workstream} /></MemoryRouter>); });
  await flush();
}

async function type(text: string) {
  const input = document.querySelector('textarea.chat-input') as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** A history request that has not answered yet, for the test to answer itself. */
function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

const text = () => document.body.textContent ?? '';
const skeleton = () => document.querySelector('.chat-skeleton');

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  sessionStorage.clear();
  forgetSnapshots();
  mocks.history.mockReset();
  mocks.send.mockReset();
  mocks.drop.mockReset();
  mocks.earlier.mockReset();
  mocks.earlier.mockResolvedValue({ entries: [], done: true });
  mocks.sizes = null;
  mocks.send.mockResolvedValue({ queued: false, turnId: 't1' });
});

afterEach(() => {
  if (container?.isConnected) { act(() => root.unmount()); container.remove(); }
  root = undefined as unknown as Root;
  container = undefined as unknown as HTMLDivElement;
});

describe('SdkChatView: a chat switched back to', () => {
  it('draws the transcript it just showed at once, then revalidates it when the box answers', async () => {
    mocks.history.mockResolvedValue(history([said('u1', 'earlier question')]));
    await show('main');
    expect(text()).toContain('earlier question');

    // Leave for a chat whose history never answers, then come back to the first
    // one while its own answer is still out.
    mocks.history.mockReturnValue(new Promise(() => {}));
    await show('docs');
    expect(text()).not.toContain('earlier question');

    const pending = deferred();
    mocks.history.mockReturnValue(pending.promise);
    await show('main');
    expect(text()).toContain('earlier question');
    expect(skeleton()).toBeNull();

    // The answer lands, and the transcript is corrected to what the box has now.
    await act(async () => { pending.resolve(history([said('u1', 'earlier question'), said('u2', 'a newer line')])); });
    await flush();
    expect(text()).toContain('a newer line');
  });

  it('keeps nothing for a chat that never drew anything: the next open starts empty as before', async () => {
    mocks.history.mockReturnValue(new Promise(() => {}));
    await show('docs');
    await show('main');
    expect(skeleton()).not.toBeNull();
  });

  it('also draws it at once when the view switches chats in place (the file view)', async () => {
    mocks.history.mockResolvedValue(history([said('u1', 'earlier question')]));
    await showInPlace('main');
    expect(text()).toContain('earlier question');
    mocks.history.mockReturnValue(new Promise(() => {}));
    await showInPlace('docs');
    expect(text()).not.toContain('earlier question');
    await showInPlace('main');
    expect(text()).toContain('earlier question');
    expect(skeleton()).toBeNull();
  });

  it('does not leave a restored running turn alive when the revalidation fails', async () => {
    mocks.history.mockResolvedValue({ ...history([said('u1', 'earlier question')]), running: true, stopsTurn: true });
    await show('main');
    expect(document.querySelector('.chat-stop-btn')).not.toBeNull();

    // Leave and come back (a new key, so a real remount), and the box cannot say this open: the kept turn is not
    // this view's to show working or to stop.
    mocks.history.mockReturnValue(new Promise(() => {}));
    await show('docs');
    mocks.history.mockRejectedValue(new Error('503'));
    await show('main');
    await flush();
    expect(document.querySelector('.chat-stop-btn')).toBeNull();
    expect(document.querySelector('.sdk-spinner')).toBeNull();
    expect(text()).toContain('Could not load the session');
  });

  it('keeps a running turn live when a refresh fails after the box answered', async () => {
    mocks.history.mockResolvedValue({ ...history([said('u1', 'earlier question')]), running: true, stopsTurn: true });
    await show('main');
    expect(document.querySelector('.chat-stop-btn')).not.toBeNull();

    // Loading earlier messages asks for the history again; that refresh fails while the turn is still running.
    mocks.history.mockRejectedValue(new Error('503'));
    await act(async () => { window.dispatchEvent(new CustomEvent(SETTLED_EVENT, { detail: 'p1' })); });
    await flush();
    expect(document.querySelector('.chat-stop-btn')).not.toBeNull();
  });

  it('bounds what it keeps by the replies it folded, not by how many chats or the box\'s counters', async () => {
    // A chat whose session was cleared: the box reports 1 KiB of the current
    // session's tail, while the reply it sends carries the sessions before it
    // too. The weight must follow the reply, or five such chats sit in memory
    // past the bound. Two replies each over half the bound: by the time the
    // second is kept the first is out (React draws the incoming view before
    // the outgoing one's cleanup runs, so the switch that evicts it still
    // draws it; the switch after that is the first open again).
    const bulk = 'x'.repeat(Math.floor(SNAPSHOT_BYTES / 2) + 1024);
    mocks.history.mockResolvedValue({ ...history([{ ...said('u1', 'kept main answer'), pad: bulk }]), bytesKept: 1024 });
    await show('main');
    mocks.history.mockResolvedValue({ ...history([{ ...said('u2', 'kept docs answer'), pad: bulk }]), bytesKept: 1024 });
    await show('docs');
    mocks.history.mockReturnValue(new Promise(() => {}));
    await show('main');
    expect(rememberedSnapshot('p1|main')).toBeNull();
    expect(rememberedSnapshot('p1|docs')).not.toBeNull();
  });

  it('weighs a kept transcript by the reply\'s decoded size when Resource Timing has one', async () => {
    // The wire size covers everything the reply carried, and is what the real
    // browser reports; the entries it folded can be small next to a reply
    // holding other sessions' history and a replayed turn.
    const half = Math.floor(SNAPSHOT_BYTES / 2) + 1024;
    mocks.sizes = () => Promise.resolve({ decodedBytes: half });
    mocks.history.mockResolvedValue(history([said('u1', 'kept main answer')]));
    await show('main');
    mocks.history.mockResolvedValue(history([said('u2', 'kept docs answer')]));
    await show('docs');
    mocks.history.mockReturnValue(new Promise(() => {}));
    await show('main');
    expect(rememberedSnapshot('p1|main')).toBeNull();
    expect(rememberedSnapshot('p1|docs')).not.toBeNull();
  });

  it('weighs a delta\'s reply by its decoded size too, not only the entries it carried', async () => {
    // The reply to a refetch holds what the box appended since the cursor, and can be large on the wire while
    // its entries are small (a turn being replayed). The correction must land on a delta as it does on a whole
    // read, or the kept transcript is weighed by an estimate the wire size disproves.
    const half = Math.floor(SNAPSHOT_BYTES / 2) + 1024;
    let size: Record<string, number> = { decodedBytes: 1 };
    mocks.sizes = () => Promise.resolve(size);
    mocks.history.mockResolvedValue({ ...history([said('u1', 'kept main answer')]), cursor: 'v1:s1:100:aa:bb:cc' });
    await show('main');

    size = { decodedBytes: half };
    mocks.history.mockResolvedValue({ ...history([said('u2', 'later line')]), cursor: 'v1:s1:200:dd:bb:cc', delta: true });
    await act(async () => { window.dispatchEvent(new CustomEvent(SETTLED_EVENT, { detail: 'p1' })); });
    await flush();

    // A second chat over half the bound: the delta's true weight is what pushes the first out.
    mocks.history.mockResolvedValue(history([said('u3', 'kept docs answer')]));
    await show('docs');
    mocks.history.mockReturnValue(new Promise(() => {}));
    await show('main');
    expect(rememberedSnapshot('p1|main')).toBeNull();
    expect(rememberedSnapshot('p1|docs')).not.toBeNull();
  });

  it('weighs a running turn once, however many refetches replay it', async () => {
    // Every refetch during a turn answers with the whole turn again, not just its new frames, so each reply's
    // decoded size carries that replay. The kept weight must follow what the view holds — one replay — or a
    // turn's reloads make one chat weigh many transcripts' worth and evict others.
    const replay = 12_000_000; // a bit over a third of the 32 MiB bound
    let size: Record<string, number> = { decodedBytes: 1000 };
    mocks.sizes = () => Promise.resolve(size);
    mocks.history.mockResolvedValue({ ...history([said('u1', 'kept main answer')]), cursor: 'v1:s1:100:aa:bb:cc' });
    await show('main');

    size = { decodedBytes: replay };
    const runningReply = (n: number) => ({
      ...history([said(`u${n}`, `line ${n}`)]),
      cursor: `v1:s1:${200 + n}:dd:bb:cc`, delta: true, running: true,
      turn: { turnId: 't1', events: [{ seq: 1, event: { type: 'turn-start', text: 'running' } }] },
    });
    for (let i = 0; i < 3; i++) {
      mocks.history.mockResolvedValue(runningReply(i));
      await act(async () => { window.dispatchEvent(new CustomEvent(SETTLED_EVENT, { detail: 'p1' })); });
      await flush();
    }

    // A second chat the size of the one replay: the two fit. Counting the replay once per refetch would put the
    // first over the bound and evict it.
    mocks.history.mockResolvedValue(history([said('u9', 'kept docs answer')]));
    await show('docs');
    mocks.history.mockReturnValue(new Promise(() => {}));
    await show('main');
    expect(rememberedSnapshot('p1|main')).not.toBeNull();
    expect(rememberedSnapshot('p1|docs')).not.toBeNull();
  });

  it('takes a capped delta\'s dropped entries off what it keeps, rather than counting them forever', async () => {
    // Both transcripts fill the chat's 600-entry cap; the delta's takes the first one's entries off the head,
    // so what is kept is about one transcript, not two. The weight must follow that: counting the dropped head
    // as well would make one chat weigh twice what it holds and evict others for no reason.
    const pad = 'x'.repeat(20_000);
    const bulk = (prefix: string) => Array.from({ length: 600 }, (_, i) => ({ ...said(`${prefix}${i}`, `${prefix} ${i}`), pad }));
    mocks.history.mockResolvedValue({ ...history(bulk('a')), cursor: 'v1:s1:100:aa:bb:cc', more: false, pagesEarlier: false });
    await show('main');

    mocks.history.mockResolvedValue({ ...history(bulk('b')), cursor: 'v1:s1:200:dd:bb:cc', delta: true, more: false, pagesEarlier: false });
    await act(async () => { window.dispatchEvent(new CustomEvent(SETTLED_EVENT, { detail: 'p1' })); });
    await flush();

    mocks.history.mockResolvedValue(history(bulk('c')));
    await show('docs');
    mocks.history.mockReturnValue(new Promise(() => {}));
    await show('main');
    // Two kept transcripts of about 12 MB each fit in the 32 MiB bound; weighing the dropped one as well (36 MB)
    // would evict the first.
    expect(rememberedSnapshot('p1|main')).not.toBeNull();
    expect(rememberedSnapshot('p1|docs')).not.toBeNull();
  });

  it('drops the cold load\'s preload when the project is still setting up, rather than taking a stale answer later', async () => {
    // A held project never mounts this view's history load, and its setup can
    // take minutes: the preload it would take on going live is out of date.
    mocks.history.mockResolvedValue(history([said('u1', 'earlier question')]));
    const held = { ...project, setupStatus: 'cloning' } as unknown as Project;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => { root.render(<MemoryRouter><SdkChatView project={held} workstream="main" /></MemoryRouter>); });
    await flush();
    expect(mocks.drop).toHaveBeenCalledWith('p1', 'main');
  });

  it('does not offer image attach from a restored chat before its history answers, and offers it once it has', async () => {
    // Text alone can queue in this browser, but an attachment cannot wait:
    // `deliver` refuses one before the box's history answer. So the composer
    // must not offer attach in that window either.
    const attach = () => document.querySelector('button[aria-label="Attach files"]') as HTMLButtonElement | null;
    const takes = (entries: unknown[]) => ({ ...history(entries), imageInput: true });
    mocks.history.mockResolvedValue(takes([said('u1', 'earlier question')]));
    await show('main');
    expect(attach()?.disabled).toBe(false);

    // Back (a real remount), with the revalidation still out: the kept transcript draws, images are not offered.
    const pending = deferred();
    mocks.history.mockReturnValue(pending.promise);
    await show('docs');
    await show('main');
    expect(text()).toContain('earlier question');
    expect(attach()?.disabled).toBe(true);

    await act(async () => { pending.resolve(takes([said('u1', 'earlier question')])); });
    await flush();
    expect(attach()?.disabled).toBe(false);
  });

  it('does not send from a restored chat whose history has not answered yet', async () => {
    mocks.history.mockResolvedValue(history([said('u1', 'earlier question')]));
    await show('main');
    // Back (a new key, so a real remount), with the revalidation still out: the transcript is the kept one.
    mocks.history.mockReturnValue(new Promise(() => {}));
    await show('docs');
    await show('main');
    expect(text()).toContain('earlier question');

    await type('are you there?');
    const input = document.querySelector('textarea.chat-input')!;
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    await flush();
    // The kept readiness is not the box's word: the message waits in this browser's queue instead of going.
    expect(mocks.send).not.toHaveBeenCalled();
    expect(document.querySelector('.sdk-user[data-pending]')?.textContent).toContain('are you there?');
  });

  it('revalidates a kept transcript with its own ETag, and a 304 keeps it exactly as it was', async () => {
    const first = { ...history([said('u1', 'earlier question')]), etag: '"orch.box1"' };
    mocks.history.mockResolvedValue(first);
    await show('main');
    expect(text()).toContain('earlier question');

    // The ETag is kept beside the transcript (chatSnapshot.ts), not in a cache of its own.
    mocks.history.mockReturnValue(new Promise(() => {}));
    await show('docs');
    expect(rememberedSnapshot('p1|main')?.etag).toBe('"orch.box1"');
    const keptChat = rememberedSnapshot('p1|main')!.chat;

    // Back: the request quotes that ETag, and nothing changed, so the box answers 304.
    mocks.history.mockResolvedValue({ notModified: true });
    await show('main');
    await flush();
    expect(mocks.history).toHaveBeenLastCalledWith('p1', 'main', { etag: '"orch.box1"' });
    expect(text()).toContain('earlier question');
    expect(skeleton()).toBeNull();

    // A 304 is not a reply: nothing was folded again, so the transcript kept on the way out is the
    // very same state object, still certified by the same ETag.
    mocks.history.mockReturnValue(new Promise(() => {}));
    await show('docs');
    expect(rememberedSnapshot('p1|main')?.chat).toBe(keptChat);
    expect(rememberedSnapshot('p1|main')?.etag).toBe('"orch.box1"');
  });

  it('replaces a kept transcript and its ETag when the box answers whole', async () => {
    mocks.history.mockResolvedValue({ ...history([said('u1', 'earlier question')]), etag: '"orch.box1"' });
    await show('main');
    mocks.history.mockReturnValue(new Promise(() => {}));
    await show('docs');
    expect(rememberedSnapshot('p1|main')?.etag).toBe('"orch.box1"');

    // The box answers whole (its half moved on): the new reply replaces the transcript, and its ETag
    // replaces the one the next open will quote.
    mocks.history.mockResolvedValue({
      ...history([said('u1', 'earlier question'), said('u2', 'a newer line')]), etag: '"orch.box2"',
    });
    await show('main');
    await flush();
    expect(text()).toContain('a newer line');
    expect(mocks.history).toHaveBeenLastCalledWith('p1', 'main', { etag: '"orch.box1"' });

    mocks.history.mockReturnValue(new Promise(() => {}));
    await show('docs');
    expect(rememberedSnapshot('p1|main')?.etag).toBe('"orch.box2"');
  });

  it('is the box\'s open once a 304 revalidates it: the composer sends and offers what the reply said', async () => {
    mocks.history.mockResolvedValue({
      ...history([said('u1', 'earlier question')]), etag: '"orch.box1"', sendsLive: true, imageInput: true,
    });
    await show('main');
    mocks.history.mockReturnValue(new Promise(() => {}));
    await show('docs');
    // Back, revalidated by a 304: no transcript came back, but the reply's own answers are the kept
    // ones, and the 304 certifies them.
    mocks.history.mockResolvedValue({ notModified: true });
    await show('main');
    await flush();

    const attach = () => document.querySelector('button[aria-label="Attach files"]') as HTMLButtonElement | null;
    expect(attach()?.disabled).toBe(false);
    await type('continue');
    const input = document.querySelector('textarea.chat-input')!;
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    await flush();
    // It goes to the box, rather than waiting in this browser's queue forever.
    expect(mocks.send).toHaveBeenCalled();
  });

  it('is the box\'s open by a 304 after a switch away and back before the other chat answered', async () => {
    // `answeredFor` outlives the switch, so a chat opened again before the other one's load answered
    // would look answered already: its 304 must still be what finishes this open, or the composer
    // stays dead and the kept continuation never comes back.
    mocks.history.mockResolvedValue({ ...history([said('u1', 'earlier question')]), etag: '"orch.box1"', sendsLive: true });
    await showInPlace('main');

    // Away to a chat whose load never answers, and straight back.
    mocks.history.mockReturnValue(new Promise(() => {}));
    await showInPlace('docs');
    mocks.history.mockResolvedValue({ notModified: true });
    await showInPlace('main');
    await flush();
    expect(mocks.history).toHaveBeenLastCalledWith('p1', 'main', { etag: '"orch.box1"' });

    await type('continue');
    const input = document.querySelector('textarea.chat-input')!;
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    await flush();
    expect(mocks.send).toHaveBeenCalled();
  });

  it('keeps a stored transcript\'s answer through a 304: the store revalidated, so the box stays parked', async () => {
    // A stored reply is Express's to revalidate (the route sets no ETag of its own for it), so its
    // 304 says nothing about the box: Alice rereading a stored conversation must not start it.
    mocks.history.mockResolvedValue({ ...history([said('u1', 'earlier question')]), stored: true, etag: 'W/"stored-body"' });
    await show('main');
    expect(readStoredOpen('p1|main')).toBe('stored');

    mocks.history.mockReturnValue(new Promise(() => {}));
    await show('docs');
    mocks.history.mockResolvedValue({ notModified: true });
    await show('main');
    await flush();
    expect(mocks.history).toHaveBeenLastCalledWith('p1', 'main', { etag: 'W/"stored-body"' });
    expect(readStoredOpen('p1|main')).toBe('stored');
    expect(openStartGate(readStoredOpen('p1|main'))).toBe('skip');
  });

  it('shows a stored chat\'s continuation once a 304 certifies the reply it came from', async () => {
    mocks.history.mockResolvedValue({
      ...history([said('u1', 'a stored line')]), stored: true, continuation: { phase: 'restoring' }, etag: '"orch.box1"',
    });
    await show('main');
    expect(text()).toContain('restoring this conversation');
    mocks.history.mockReturnValue(new Promise(() => {}));
    await show('docs');
    // Restored before the box answers, the continuation says nothing yet: it can take sends, so it
    // waits for the box's word like every other live bit.
    expect(text()).not.toContain('restoring this conversation');
    mocks.history.mockResolvedValue({ notModified: true });
    await show('main');
    await flush();
    expect(text()).toContain('restoring this conversation');
  });

  it('still pages earlier history after a 304, from the entries the kept snapshot carries', async () => {
    mocks.history.mockResolvedValue({ ...history([said('u1', 'the oldest kept line')]), more: true, etag: '"orch.box1"' });
    await show('main');
    const earlierButton = () => document.querySelector('button.chat-earlier') as HTMLButtonElement | null;
    expect(earlierButton()).not.toBeNull();

    mocks.history.mockReturnValue(new Promise(() => {}));
    await show('docs');
    mocks.history.mockResolvedValue({ notModified: true });
    await show('main');
    await flush();
    // A 304 has no entries, but the kept ones page just as well.
    expect(earlierButton()).not.toBeNull();
    await act(async () => { earlierButton()!.click(); });
    await flush();
    expect(mocks.earlier).toHaveBeenCalledWith('p1', 'main', 'u1', undefined);
  });

  it('does not send an ETag once the transcript moved on without a newer reply', async () => {
    mocks.history.mockResolvedValue({ ...history([said('u1', 'earlier question')]), etag: '"orch.box1"' });
    await show('main');

    // A line this tab appended to the transcript (a send's own bubble) is not part of the reply the
    // ETag came with, so the ETag must not go out with the transcript that holds it.
    await type('a follow-up');
    const input = document.querySelector('textarea.chat-input')!;
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    await flush();
    expect(mocks.send).toHaveBeenCalled();
    expect(text()).toContain('a follow-up');

    mocks.history.mockReturnValue(new Promise(() => {}));
    await show('docs');
    expect(rememberedSnapshot('p1|main')?.etag).toBeUndefined();

    // And the open that restores it asks whole, not with the stale ETag.
    mocks.history.mockReturnValue(new Promise(() => {}));
    await show('main');
    expect(mocks.history.mock.calls.some(call => (call[2] as { etag?: string } | undefined)?.etag === '"orch.box1"')).toBe(false);
  });
});
