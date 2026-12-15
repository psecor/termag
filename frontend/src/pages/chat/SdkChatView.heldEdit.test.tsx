// @vitest-environment jsdom
// The held queue's pencil and trash (HeldMessages.tsx): a queued message comes back into the composer
// to edit while the queue pauses; saving it updates the queue in place; Escape or Cancel edit restores;
// the trash asks first and deletes on it; and a turn ending while the queue is paused sends nothing —
// nor does closing the view mid-edit leave the copy anywhere (the draft never holds it).
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../types';

const mocks = vi.hoisted(() => ({
  history: vi.fn(),
  send: vi.fn(),
  interrupt: vi.fn(),
  reclaim: vi.fn(),
  takeHeld: vi.fn(),
  noBoxes: [] as unknown[],
}));

vi.mock('../../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  chatApi: { history: mocks.history, send: mocks.send, reclaim: mocks.reclaim, takeHeld: mocks.takeHeld, interrupt: mocks.interrupt, openInTerminal: vi.fn(), trust: vi.fn() },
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
vi.mock('../../contexts/AuthContext', async importOriginal => ({
  ...(await importOriginal<typeof import('../../contexts/AuthContext')>()),
  useAuth: () => ({ user: { id: 'u1', chatSendMode: 'queue' } }),
}));
vi.mock('../../chat/ClaudeLoginCard', () => ({ ClaudeLoginCard: () => null }));

// React Aria's popover reads a CSP nonce through CSS.escape, which jsdom lacks.
const css = globalThis as { CSS?: { escape?: (s: string) => string } };
css.CSS ??= {};
css.CSS.escape ??= (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, c => `\\${c}`);

import { SdkChatView } from './SdkChatView';
import { chatEvents } from '../../chat/chatEvents';
import { resetHeldForTests } from '../../chat/heldMessages';

const project = {
  id: 'p1', name: 'web', instanceId: null, repoUrl: null, setupStatus: 'ready', setupError: null, role: 'owner', workflows: [], workstreams: [],
} as unknown as Project;

function historyOn(model: string, o: { running?: boolean } = {}) {
  const { running = false } = o;
  return {
    chatKey: 'p1--main', workstream: 'main', sessionId: 's1', running, queued: 0, checkoutReady: true,
    entries: [], turns: [], model, trust: { trusted: true, reason: 'trusted', mode: 'bypassPermissions' }, canTrust: true,
  };
}

// The held list's storage, keyed as heldMessages.ts keys it (the viewer, then the chat), oldest first.
const HELD_KEY = 'termag.chat.held.u1|p1|main';
const heldRows = () => JSON.parse(sessionStorage.getItem(HELD_KEY) ?? '[]') as Array<{ id: string; text: string }>;
const seedHeld = (rows: Array<{ id: string; text: string }>) => sessionStorage.setItem(HELD_KEY, JSON.stringify(rows.map(r => ({ ...r, attachments: 0 }))));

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

async function type(text: string) {
  const input = document.querySelector('textarea.chat-input') as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const button = (name: string) => [...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? b.textContent) === name) as HTMLButtonElement | null;
const heldTitle = () => document.querySelector('.chat-held-title')?.textContent ?? null;
/** A turn ending on its own, as the box's frame says it (not a stop). */
const endTurn = () => act(() => { chatEvents.publish({ type: 'chat', projectId: 'p1', workstream: 'main', turnId: 't1', event: { type: 'turn-end' } }); });

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  sessionStorage.clear();
  // The held list keeps its memory between views (chat/heldMessages.ts): forget it, so each test's seed is what the view reads.
  resetHeldForTests();
  mocks.history.mockReset();
  mocks.send.mockReset();
  mocks.send.mockResolvedValue({ queued: false, turnId: 't1' });
  mocks.interrupt.mockReset();
  mocks.interrupt.mockResolvedValue({});
  mocks.reclaim.mockReset();
  mocks.reclaim.mockResolvedValue({ reclaimed: true });
  mocks.takeHeld.mockReset();
});

afterEach(() => { if (container?.isConnected) unmount(); });

describe('SdkChatView held-message edit and delete', () => {
  it('the pencil pauses the queue, puts the message in the composer, and Enter saves the edit back into it, in its place', async () => {
    seedHeld([{ id: 'a', text: 'do X instead' }, { id: 'b', text: 'and also Y' }]);
    mocks.history.mockResolvedValue(historyOn('sonnet', { running: true }));
    await render();
    expect(heldTitle()).toBe('2 messages queued · sent when this turn ends');
    await act(async () => { button('Edit queued message 1: do X instead')!.click(); });
    await flush();
    expect((document.querySelector('textarea.chat-input') as HTMLTextAreaElement).value).toBe('do X instead');
    expect(heldTitle()).toBe('2 messages queued · paused while you edit one');
    expect(button('Send all now')).toBeUndefined();
    await type('do X and Y instead');
    await act(async () => { (document.querySelector('form.chat-composer') as HTMLFormElement).requestSubmit(); });
    await flush();
    // The queue was updated, in the message's place, and nothing went to the chat.
    expect(mocks.send).not.toHaveBeenCalled();
    expect(heldRows().map(r => r.text)).toEqual(['do X and Y instead', 'and also Y']);
    // The edit consumed the composer: what it held before (nothing) is what is there now, and the pause lifted.
    expect((document.querySelector('textarea.chat-input') as HTMLTextAreaElement).value).toBe('');
    expect(heldTitle()).toBe('2 messages queued · sent when this turn ends');
  });

  it('Escape, and the Cancel edit button, restore the queue and the draft that was there before', async () => {
    seedHeld([{ id: 'a', text: 'queued words' }]);
    mocks.history.mockResolvedValue(historyOn('sonnet', { running: true }));
    await render();
    await type('my own draft');
    await act(async () => { button('Edit queued message 1: queued words')!.click(); });
    await flush();
    expect((document.querySelector('textarea.chat-input') as HTMLTextAreaElement).value).toBe('queued words');
    await type('queued words, edited');
    // Escape in the composer cancels the edit.
    await act(async () => {
      (document.querySelector('textarea.chat-input') as HTMLTextAreaElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush();
    expect((document.querySelector('textarea.chat-input') as HTMLTextAreaElement).value).toBe('my own draft');
    expect(heldRows().map(r => r.text)).toEqual(['queued words']);
    expect(heldTitle()).toBe('1 message queued · sent when this turn ends');
    // The Cancel edit button above the input does the same, from a second edit.
    await act(async () => { button('Edit queued message 1: queued words')!.click(); });
    await flush();
    expect(button('Cancel edit')!.textContent).toBe('Cancel edit');
    await act(async () => { button('Cancel edit')!.click(); });
    await flush();
    expect((document.querySelector('textarea.chat-input') as HTMLTextAreaElement).value).toBe('my own draft');
    expect(heldRows().map(r => r.text)).toEqual(['queued words']);
  });

  it('a turn ending while the queue is paused sends nothing, and the list waits', async () => {
    seedHeld([{ id: 'a', text: 'queued words' }]);
    mocks.history.mockResolvedValue(historyOn('sonnet', { running: true }));
    await render();
    await act(async () => { button('Edit queued message 1: queued words')!.click(); });
    await flush();
    endTurn();
    await flush();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(heldRows().map(r => r.text)).toEqual(['queued words']);
    // Cancelling the edit afterwards leaves the list for Enter, as a turn end unseen does.
    await act(async () => { button('Cancel edit')!.click(); });
    await flush();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(heldRows().map(r => r.text)).toEqual(['queued words']);
  });

  it('the trash asks first; the queue is paused until the dialog ends, and only its Delete removes the row', async () => {
    seedHeld([{ id: 'a', text: 'queued words' }, { id: 'b', text: 'the other one' }]);
    mocks.history.mockResolvedValue(historyOn('sonnet', { running: true }));
    await render();
    await act(async () => { button('Delete queued message 1: queued words')!.click(); });
    await flush();
    // The queue is paused while the dialog is open; a turn ending now sends nothing.
    expect(heldTitle()).toBe('2 messages queued · paused while you delete one');
    expect(button('Send all now')).toBeUndefined();
    endTurn();
    await flush();
    expect(mocks.send).not.toHaveBeenCalled();
    // Cancel keeps the row, and the pause lifts with the dialog. The turn ended while it was open,
    // so the list is not waiting on one any more — it stays for Enter, as any turn end unseen does.
    await act(async () => { button('Cancel')!.click(); });
    await flush();
    expect(heldRows().map(r => r.text)).toEqual(['queued words', 'the other one']);
    expect(heldTitle()).toBe('2 messages queued · not sent yet');
    // Delete, on the confirmation, removes just that row.
    await act(async () => { button('Delete queued message 1: queued words')!.click(); });
    await flush();
    await act(async () => { [...document.querySelectorAll('button')].find(b => b.textContent === 'Delete')!.click(); });
    await flush();
    expect(heldRows().map(r => r.text)).toEqual(['the other one']);
    expect(heldTitle()).toBe('1 message queued · not sent yet'); // the turn ended while the dialog was open
  });

  it('closing the view mid-edit drops only the edit: the queue keeps the message and the draft never holds the copy', async () => {
    seedHeld([{ id: 'a', text: 'queued words' }]);
    mocks.history.mockResolvedValue(historyOn('sonnet', { running: true }));
    await render();
    await type('my own draft');
    await act(async () => { button('Edit queued message 1: queued words')!.click(); });
    await flush();
    await type('queued words, edited'); // typing the edit never reaches the draft store
    unmount();
    // What the tab left behind: the queue as it was, and the draft as it was before the edit began.
    expect(heldRows().map(r => r.text)).toEqual(['queued words']);
    expect(localStorage.getItem('termag.chat.draft.p1|main')).toBe('my own draft');
    // The view back: the queue unpaused and intact, the composer where the draft left it.
    await render();
    expect(heldTitle()).toBe('1 message queued · sent when this turn ends');
    expect((document.querySelector('textarea.chat-input') as HTMLTextAreaElement).value).toBe('my own draft');
    expect(button('Cancel edit')).toBeUndefined();
  });

  it('an exact "/goal" in the composer saves the queued edit instead of opening the goal dialog', async () => {
    seedHeld([{ id: 'a', text: '/goal Do the thing' }]);
    mocks.history.mockResolvedValue({ ...historyOn('sonnet', { running: true }), goalControls: true });
    await render();
    await act(async () => { button('Edit queued message 1: /goal Do the thing')!.click(); });
    await flush();
    expect((document.querySelector('textarea.chat-input') as HTMLTextAreaElement).value).toBe('/goal Do the thing');
    await type('/goal');
    await act(async () => { (document.querySelector('form.chat-composer') as HTMLFormElement).requestSubmit(); });
    await flush();
    // The edit was saved as the words it is; no goal dialog opened, and the queue unpaused.
    expect(mocks.send).not.toHaveBeenCalled();
    expect(heldRows().map(r => r.text)).toEqual(['/goal']);
    expect(heldTitle()).toBe('1 message queued · sent when this turn ends');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('a save keeps the attachments a reload lost: the row still shows and still counts them', async () => {
    // The shape a reload could not keep: a count of attachments with no bytes (chat/heldMessages.ts lost).
    sessionStorage.setItem(HELD_KEY, JSON.stringify([{ id: 'a', text: '', attachments: 2 }]));
    mocks.history.mockResolvedValue(historyOn('sonnet', { running: true }));
    await render();
    expect([...document.querySelectorAll('.chat-held-text')].map(n => n.textContent)).toEqual(['2 attachments']);
    await act(async () => { button('Edit queued message 1: 2 attachments')!.click(); });
    await flush();
    await type('words instead');
    await act(async () => { (document.querySelector('form.chat-composer') as HTMLFormElement).requestSubmit(); });
    await flush();
    // The save changed the words, not what a reload kept: the row still carries the lost two.
    expect(JSON.parse(sessionStorage.getItem(HELD_KEY) ?? '[]')).toEqual([
      { id: 'a', text: 'words instead', attachments: 2 },
    ]);
  });

  it('a take-back already on its way waits out an open edit, and reaches the composer when the edit ends', async () => {
    seedHeld([{ id: 'a', text: 'queued words' }]);
    let answer: (v: unknown) => void = () => {};
    mocks.takeHeld.mockImplementation(() => new Promise(r => { answer = r; }));
    mocks.history.mockResolvedValue({
      ...historyOn('sonnet', { running: true }),
      continuation: { held: [{ id: 'm1', text: 'come back to me', error: 'the turn was stopped', mine: true }] },
    });
    await render();
    await flush();
    expect(mocks.takeHeld).toHaveBeenCalledTimes(1); // the take itself; its server copy is gone from here on
    // The edit opens while the take-back is still on its way.
    await act(async () => { button('Edit queued message 1: queued words')!.click(); });
    await flush();
    await type('queued words, edited');
    await act(async () => { answer({ text: 'come back to me', images: [], error: 'the turn was stopped' }); });
    await flush();
    // The edit's buffer is untouched by what came back: the recovery waits for the edit to end.
    expect((document.querySelector('textarea.chat-input') as HTMLTextAreaElement).value).toBe('queued words, edited');
    expect(heldRows().map(r => r.text)).toEqual(['queued words']);
    await act(async () => { button('Cancel edit')!.click(); });
    await flush();
    // The edit done: the composer gets the message that came home, with why.
    expect((document.querySelector('textarea.chat-input') as HTMLTextAreaElement).value).toBe('come back to me');
    expect(document.body.textContent).toContain('Not sent: the turn was stopped');
    expect(heldRows().map(r => r.text)).toEqual(['queued words']);
  });

  it('returning the session from Lab while an edit is open sends nothing and leaves the edit as it is', async () => {
    seedHeld([{ id: 'a', text: 'queued words' }]);
    mocks.history.mockResolvedValue({ ...historyOn('sonnet', { running: true }), terminalHolds: true });
    await render();
    await act(async () => { button('Edit queued message 1: queued words')!.click(); });
    await flush();
    await type('queued words, edited');
    // The hold notice's way back: it returns the session, and the edit is not a message to send with it.
    const back = [...document.querySelectorAll('button')].find(b => /Return it to this chat/.test(b.textContent ?? ''));
    expect(back).toBeTruthy();
    await act(async () => { back!.click(); });
    await flush();
    expect(mocks.reclaim).toHaveBeenCalledTimes(1);
    expect(mocks.reclaim.mock.calls[0][2]).toBe('');
    // The edit is still in the composer, and the queue is still paused while it is open.
    expect((document.querySelector('textarea.chat-input') as HTMLTextAreaElement).value).toBe('queued words, edited');
    expect(heldTitle()).toBe('1 message queued · paused while you edit one');
  });
});
