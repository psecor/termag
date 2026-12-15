// @vitest-environment jsdom
// A queued bubble's pencil and trash (chat-queue-edit-v1): the message the *box* holds behind the
// turn, addressed by its send id. The pencil brings it into the composer under a box-side lease;
// saving goes back to the box in place; the trash asks first and drops it on confirm.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../types';

const mocks = vi.hoisted(() => ({
  history: vi.fn(),
  send: vi.fn(),
  interrupt: vi.fn(),
  queueHold: vi.fn(),
  queueReplace: vi.fn(),
  queueDrop: vi.fn(),
  noBoxes: [] as unknown[],
  frames: new Set<(f: unknown) => void>(),
  reconnects: [] as (() => void)[],
}));

vi.mock('../../contexts/AuthContext', async importOriginal => ({
  ...(await importOriginal<typeof import('../../contexts/AuthContext')>()),
  useAuth: () => ({ user: { id: 'u1', email: 'e2e@termag.local', chatSendMode: 'steer' }, updatePreferences: vi.fn() }),
}));

// The reconnect refetch fires at once in tests: a history refresh a moment
// after the notification, so a test can re-key the bubbles mid-edit.
vi.mock('../../utils/connection', async importOriginal => ({
  ...(await importOriginal<typeof import('../../utils/connection')>()),
  reconnectRefetchDelayMs: () => 10,
}));
vi.mock('../../launchpad/sprite', () => ({ ensureLaunchPadSprite: () => Promise.resolve() }));

vi.mock('../../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  chatApi: {
    history: mocks.history, send: mocks.send, reclaim: vi.fn(), interrupt: mocks.interrupt, openInTerminal: vi.fn(), trust: vi.fn(),
    queueHold: mocks.queueHold, queueReplace: mocks.queueReplace, queueDrop: mocks.queueDrop,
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
  chatEvents: { subscribe: (fn: (f: unknown) => void) => { mocks.frames.add(fn); return () => { mocks.frames.delete(fn); }; }, subscribeReconnect: (fn: () => void) => { mocks.reconnects.push(fn); return () => { const at = mocks.reconnects.indexOf(fn); if (at >= 0) mocks.reconnects.splice(at, 1); }; } },
}));
vi.mock('../../chat/ClaudeLoginCard', () => ({ ClaudeLoginCard: () => null }));

// React Aria's popover reads a CSP nonce through CSS.escape, which jsdom lacks.
const css = globalThis as { CSS?: { escape?: (s: string) => string } };
css.CSS ??= {};
css.CSS.escape ??= (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, c => `\\${c}`);

import { SdkChatView } from './SdkChatView';
import { resetHeldForTests } from '../../chat/heldMessages';

const project = {
  id: 'p1', name: 'web', instanceId: null, repoUrl: null, setupStatus: 'ready', setupError: null, role: 'owner', workflows: [], workstreams: [],
} as unknown as Project;

/** A turn under way that reads nothing mid-turn: a send goes to the box as the next turn. */
function working(queueEdit: boolean) {
  return {
    chatKey: 'p1--main', workstream: 'main', sessionId: 's1', running: true, queued: 0, checkoutReady: true,
    entries: [], turns: [], model: 'sonnet', trust: { trusted: true, reason: 'trusted', mode: 'bypassPermissions' }, canTrust: true,
    ...(queueEdit ? { queueEdit: true } : {}),
  };
}

let root: Root;
let container: HTMLDivElement;

async function flush() {
  await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
}

async function render(role = 'owner') {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const view = <MemoryRouter><SdkChatView project={{ ...project, role } as typeof project} workstream="main" /></MemoryRouter>;
  await act(async () => {
    root.render(view);
  });
  await flush();
}

function unmount() {
  act(() => root.unmount());
  container.remove();
}

async function type(text: string) {
  const input = document.querySelector('textarea.chat-input') as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function enter(options: KeyboardEventInit = {}) {
  const input = document.querySelector('textarea.chat-input') as HTMLTextAreaElement;
  await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options })); });
  await flush();
}

async function click(selector: string) {
  const el = document.querySelector(selector) as HTMLButtonElement | null;
  expect(el, selector).toBeTruthy();
  await act(async () => { el!.click(); });
  await flush();
}

/** Queues one message behind the running turn: the bubble reads "queued · sent after this turn". */
async function queueOne(text: string) {
  mocks.send.mockImplementationOnce(async () => ({ queued: true, position: 1 }));
  await type(text);
  await enter();
  expect(mocks.send).toHaveBeenCalledTimes(1);
  expect([...document.querySelectorAll('.sdk-user-note')].map(n => n.textContent)).toEqual(['queued · sent after this turn']);
}

const notes = () => [...document.querySelectorAll('.sdk-user-note')].map(n => n.textContent);
const input = () => document.querySelector('textarea.chat-input') as HTMLTextAreaElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  sessionStorage.clear();
  mocks.history.mockReset();
  mocks.send.mockReset();
  mocks.interrupt.mockReset();
  mocks.queueHold.mockReset();
  mocks.queueReplace.mockReset();
  mocks.queueDrop.mockReset();
  mocks.queueHold.mockResolvedValue({});
  mocks.queueReplace.mockResolvedValue({});
  mocks.queueDrop.mockResolvedValue({});
  mocks.send.mockResolvedValue({ queued: false, turnId: 't1' });
  mocks.reconnects.length = 0;
  resetHeldForTests();
});

afterEach(() => { if (container?.isConnected) unmount(); });

describe('SdkChatView: a queued bubble\'s pencil and trash (chat-queue-edit-v1)', () => {
  it('brings a queued message back into the composer, saves the edit back to the box in place, and releases the lease', async () => {
    mocks.history.mockResolvedValue(working(true));
    await render();
    await queueOne('then do this');
    expect(input().value).toBe('');

    await click('button[aria-label="Edit queued message: then do this"]');
    // The composer now holds the queued message, and the box's queue is held by the lease.
    expect(input().value).toBe('then do this');
    expect(mocks.queueReplace).not.toHaveBeenCalled();
    expect(mocks.queueHold).toHaveBeenCalledWith('p1', 'main', 60_000);

    await type('then do that instead');
    await enter();
    // Saved back to the box by send id, in its place; nothing new was sent to the chat.
    expect(mocks.queueReplace).toHaveBeenCalledTimes(1);
    const [pid, ws, sendId, text] = mocks.queueReplace.mock.calls[0];
    expect(pid).toBe('p1');
    expect(ws).toBe('main');
    expect(sendId).toMatch(/^[A-Za-z0-9-]{8,64}$/);
    expect(text).toBe('then do that instead');
    expect(mocks.send).toHaveBeenCalledTimes(1);
    // The composer gives back what it held before the edit, and the bubble reads the edit at once.
    expect(input().value).toBe('');
    expect(document.body.textContent).toContain('then do that instead');
    expect(document.body.textContent).not.toContain('then do this');
    // The pause lifted with the edit, so the lease was released.
    expect(mocks.queueHold).toHaveBeenCalledWith('p1', 'main', 0);
  });

  it('restores the queue on Escape: the box keeps the message, and the composer gives back the draft', async () => {
    mocks.history.mockResolvedValue(working(true));
    await render();
    await queueOne('then do this');
    await type('a draft worth keeping');

    await click('button[aria-label="Edit queued message: then do this"]');
    expect(input().value).toBe('then do this');
    await act(async () => { input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    await flush();
    // The draft came back, the queued message is untouched, and the lease was released.
    expect(input().value).toBe('a draft worth keeping');
    expect(mocks.queueReplace).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('then do this');
    expect(mocks.queueHold).toHaveBeenCalledWith('p1', 'main', 0);
  });

  it('deletes a queued message after the confirmation, and leaves it on cancel', async () => {
    mocks.history.mockResolvedValue(working(true));
    await render();
    await queueOne('then do this');

    await click('button[aria-label="Delete queued message: then do this"]');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('then do this');
    // Asking holds the queue too (the lease), and drops nothing yet.
    expect(mocks.queueDrop).not.toHaveBeenCalled();
    expect(mocks.queueHold).toHaveBeenCalledWith('p1', 'main', 60_000);

    await act(async () => { ([...document.querySelectorAll('[role="dialog"] button')] as HTMLButtonElement[]).find(b => b.textContent === 'Cancel')!.click(); });
    await flush();
    expect(mocks.queueDrop).not.toHaveBeenCalled();
    expect(notes()).toEqual(['queued · sent after this turn']);
    expect(mocks.queueHold).toHaveBeenCalledWith('p1', 'main', 0);

    // Now for real: the box drops it by send id, and the bubble comes down at once.
    await click('button[aria-label="Delete queued message: then do this"]');
    await act(async () => { ([...document.querySelectorAll('[role="dialog"] button')] as HTMLButtonElement[]).find(b => b.textContent === 'Delete')!.click(); });
    await flush();
    expect(mocks.queueDrop).toHaveBeenCalledTimes(1);
    const [pid, ws, sendId] = mocks.queueDrop.mock.calls[0];
    expect(pid).toBe('p1');
    expect(ws).toBe('main');
    expect(sendId).toMatch(/^[A-Za-z0-9-]{8,64}$/);
    expect(notes()).toEqual([]);
  });

  it('the release of the queue waits for the drop: a confirmed delete cannot start the message it just removed', async () => {
    mocks.history.mockResolvedValue(working(true));
    await render();
    await queueOne('then do this');
    let answer: (v: unknown) => void = () => {};
    mocks.queueDrop.mockImplementation(() => new Promise(r => { answer = r; }));
    await click('button[aria-label="Delete queued message: then do this"]');
    await act(async () => { ([...document.querySelectorAll('[role="dialog"] button')] as HTMLButtonElement[]).find(b => b.textContent === 'Delete')!.click(); });
    await flush();
    // The box has not taken the drop yet: no release may go, or an idle box would start the message.
    expect(mocks.queueDrop).toHaveBeenCalledTimes(1);
    expect(mocks.queueHold).not.toHaveBeenCalledWith('p1', 'main', 0);
    await act(async () => { answer({ dropped: 1, queued: 0 }); });
    await flush();
    // Only once the drop settled does the pause lift.
    expect(mocks.queueHold).toHaveBeenCalledWith('p1', 'main', 0);
    expect(notes()).toEqual([]);
  });

  it('shows neither button to a viewer who is not the chat\'s owner', async () => {
    mocks.history.mockResolvedValue(working(true));
    await render('collaborator');
    await queueOne('then do this');
    expect(document.querySelector('button[aria-label="Edit queued message: then do this"]')).toBeNull();
    expect(document.querySelector('button[aria-label="Delete queued message: then do this"]')).toBeNull();
    expect(mocks.queueHold).not.toHaveBeenCalled();
  });

  it('the buttons show on the queue file\'s own messages, not on one already in the turn\'s inbox', async () => {
    mocks.history.mockResolvedValue({
      ...working(true),
      waiting: [
        { text: 'still queued: tighten the flaky test', sendId: 'send-queued-001' },
        { text: 'in the inbox: read me next step', sendId: 'send-inbox-0001', inbox: true },
      ],
    });
    await render();
    expect([...document.querySelectorAll('.sdk-user-note')].map(n => n.textContent)).toEqual(['queued · sent after this turn', 'queued · sent after this turn']);
    expect(document.querySelector('button[aria-label="Edit queued message: still queued: tighten the flaky test"]')).toBeTruthy();
    expect(document.querySelector('button[aria-label="Delete queued message: still queued: tighten the flaky test"]')).toBeTruthy();
    expect(document.querySelector('button[aria-label="Edit queued message: in the inbox: read me next step"]')).toBeNull();
    expect(document.querySelector('button[aria-label="Delete queued message: in the inbox: read me next step"]')).toBeNull();
  });

  it('shows neither button without the box\'s chat-queue-edit-v1 capability (an older box agent)', async () => {
    mocks.history.mockResolvedValue(working(false));
    await render();
    await queueOne('then do this');
    expect(document.querySelector('button[aria-label="Edit queued message: then do this"]')).toBeNull();
    expect(document.querySelector('button[aria-label="Delete queued message: then do this"]')).toBeNull();
    expect(mocks.queueHold).not.toHaveBeenCalled();
  });

  it('an edit of a message the box already took restores quietly instead of erroring', async () => {
    mocks.history.mockResolvedValue(working(true));
    await render();
    await queueOne('then do this');
    await click('button[aria-label="Edit queued message: then do this"]');
    await type('too late');
    const refused = Object.assign(new Error('taken'), { response: { data: { error: 'taken', code: 'taken' } } });
    mocks.queueReplace.mockRejectedValueOnce(refused);
    await enter();
    // The edit ends as if cancelled: the composer gives back the draft, the bubble stays as it was.
    expect(input().value).toBe('');
    expect(document.body.textContent).toContain('then do this');
    expect(document.body.textContent).not.toContain('too late');
    expect(mocks.queueHold).toHaveBeenCalledWith('p1', 'main', 0);
  });

  it('a save still under way holds the lease\'s release, and its settle does not clobber the composer the cancel gave back (Bugbot on #2618)', async () => {
    mocks.history.mockResolvedValue(working(true));
    await render();
    await queueOne('then do this');
    await type('a draft worth keeping');
    await click('button[aria-label="Edit queued message: then do this"]');
    let answer: (v: unknown) => void = () => {};
    mocks.queueReplace.mockImplementation(() => new Promise(r => { answer = r; }));
    await type('then do that instead');
    await enter();
    // The save is under way: no release may go, or an idle box would start the message still unedited.
    expect(mocks.queueReplace).toHaveBeenCalledTimes(1);
    expect(mocks.queueHold).not.toHaveBeenCalledWith('p1', 'main', 0);
    // The person cancels while it saves, and types on.
    await act(async () => { input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    await flush();
    expect(mocks.queueHold).not.toHaveBeenCalledWith('p1', 'main', 0);
    await type('typed after the cancel');
    await act(async () => { answer({ replaced: 1, queued: 1 }); });
    await flush();
    // The late settle leaves the composer as the cancel and the person left it.
    expect(input().value).toBe('typed after the cancel');
  });

  it('a keystroke while the save is under way does not strand the edit (Bugbot on #2618)', async () => {
    mocks.history.mockResolvedValue(working(true));
    await render();
    await queueOne('then do this');
    await click('button[aria-label="Edit queued message: then do this"]');
    let answer: (v: unknown) => void = () => {};
    mocks.queueReplace.mockImplementation(() => new Promise(r => { answer = r; }));
    await type('then do that instead');
    await enter();
    // A keystroke while the save is under way: the edit object is renewed, but the save is still its own.
    await type('x');
    await act(async () => { answer({ replaced: 1, queued: 1 }); });
    await flush();
    // The save settled: the bubble reads the edit, and the composer holds the pre-edit draft.
    expect(document.body.textContent).toContain('then do that instead');
    expect(input().value).toBe('');
  });

  it('a second save or drop while one is under way sends nothing more (Bugbot on #2618)', async () => {
    mocks.history.mockResolvedValue(working(true));
    await render();
    await queueOne('then do this');
    await click('button[aria-label="Edit queued message: then do this"]');
    let answer: (v: unknown) => void = () => {};
    mocks.queueReplace.mockImplementation(() => new Promise(r => { answer = r; }));
    await enter();
    await enter(); // the first save is still on the wire
    expect(mocks.queueReplace).toHaveBeenCalledTimes(1);
    await act(async () => { answer({ replaced: 1, queued: 1 }); });
    await flush();
    expect(input().value).toBe('');
  });

  it('a history refresh that re-keys the bubbles mid-edit does not strand the save (Bugbot on #2618)', async () => {
    mocks.history.mockResolvedValue(working(true));
    await render();
    await queueOne('then do this');
    const sendId = mocks.send.mock.calls[0][6] as string;
    await click('button[aria-label="Edit queued message: then do this"]');
    // A refresh re-adds the waiting messages: another queued one ahead of this
    // one takes the key the edited bubble held, and the bubble is re-keyed.
    mocks.history.mockResolvedValue({
      ...working(true),
      waiting: [
        { text: 'a newer queued message', sendId: 'send-newer-001' },
        { text: 'then do this', sendId },
      ],
    });
    await act(async () => { for (const fn of [...mocks.reconnects]) fn(); });
    // The refresh applies when its load lands: wait for the re-keyed bubbles it brings.
    for (let i = 0; i < 20 && !document.body.textContent?.includes('a newer queued message'); i++) {
      await act(async () => { await new Promise(r => setTimeout(r, 50)); });
    }
    await flush();
    await type('then do that instead');
    await enter();
    // The save settled on the bubble it belongs to, by send id: the edited message
    // reads the edit, and the newer one is none the wiser.
    expect(mocks.queueReplace).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('then do that instead');
    expect(document.body.textContent).toContain('a newer queued message');
  });

  it('a drop under way settles on the chat it was asked in, not on the one now open (Bugbot on #2618)', async () => {
    mocks.history.mockResolvedValue(working(true));
    await render();
    await queueOne('then do this');
    let answer: (v: unknown) => void = () => {};
    mocks.queueDrop.mockImplementation(() => new Promise(r => { answer = r; }));
    await click('button[aria-label="Delete queued message: then do this"]');
    await act(async () => { ([...document.querySelectorAll('[role="dialog"] button')] as HTMLButtonElement[]).find(b => b.textContent === 'Delete')!.click(); });
    await flush();
    // Another chat opens while the drop is under way, and its own queued message takes the same slot.
    mocks.history.mockResolvedValue({ ...working(true), waiting: [{ text: 'the other chat\'s queued message', sendId: 'send-other-001' }] });
    await act(async () => { root.render(<MemoryRouter><SdkChatView project={project} workstream="other" /></MemoryRouter>); });
    await flush();
    expect(notes()).toEqual(['queued · sent after this turn']);
    await act(async () => { answer({ dropped: 1, queued: 0 }); });
    await flush();
    // The drop leaves the other chat's bubble alone: bubbles are matched by send id,
    // never by a per-chat key another chat's can share.
    expect(notes()).toEqual(['queued · sent after this turn']);
  });
});
