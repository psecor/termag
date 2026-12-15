// @vitest-environment jsdom
// Steer or queue: what Enter does while the agent works.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../types';

const mocks = vi.hoisted(() => ({
  history: vi.fn(),
  send: vi.fn(),
  interrupt: vi.fn(),
  noBoxes: [] as unknown[],
  mode: 'steer' as 'steer' | 'queue' | undefined,
  order: [] as string[],
  frames: new Set<(f: unknown) => void>(),
}));

vi.mock('../../contexts/AuthContext', async importOriginal => ({
  ...(await importOriginal<typeof import('../../contexts/AuthContext')>()),
  useAuth: () => ({ user: { id: 'u1', email: 'e2e@termag.local', chatSendMode: mocks.mode }, updatePreferences: vi.fn() }),
}));
vi.mock('../../launchpad/sprite', () => ({ ensureLaunchPadSprite: () => Promise.resolve() }));

vi.mock('../../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  chatApi: { history: mocks.history, send: mocks.send, reclaim: vi.fn(), interrupt: mocks.interrupt, openInTerminal: vi.fn(), trust: vi.fn() },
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
  chatEvents: { subscribe: (fn: (f: unknown) => void) => { mocks.frames.add(fn); return () => { mocks.frames.delete(fn); }; }, subscribeReconnect: () => () => {} },
}));
vi.mock('../../chat/ClaudeLoginCard', () => ({ ClaudeLoginCard: () => null }));
// jsdom draws no images: an attached file comes back prepared as it would in a browser.
vi.mock('../../chat/chatImageData', async importOriginal => ({
  ...(await importOriginal<typeof import('../../chat/chatImageData')>()),
  prepareAttachment: async (f: File) => ({ id: `img-${f.name}`, mediaType: f.type, data: 'aGVsbG8=', src: 'data:image/png;base64,aGVsbG8=', name: f.name }),
}));

// React Aria's popover reads a CSP nonce through CSS.escape, which jsdom lacks.
const css = globalThis as { CSS?: { escape?: (s: string) => string } };
css.CSS ??= {};
css.CSS.escape ??= (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, c => `\\${c}`);

import { SdkChatView } from './SdkChatView';
import { resetHeldForTests, setHeld, type HeldMessage } from '../../chat/heldMessages';
import { ChatChromeProvider } from './chatChrome';

const project = {
  id: 'p1', name: 'web', instanceId: null, repoUrl: null, setupStatus: 'ready', setupError: null, role: 'owner', workflows: [], workstreams: [],
} as unknown as Project;

function historyOn(model: string) {
  return {
    chatKey: 'p1--main', workstream: 'main', sessionId: 's1', running: false, queued: 0, checkoutReady: true,
    entries: [], turns: [], model, trust: { trusted: true, reason: 'trusted', mode: 'bypassPermissions' }, canTrust: true,
  };
}

let root: Root;
let container: HTMLDivElement;

async function flush() {
  await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
}

async function render(refresh = false) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const view = <MemoryRouter><SdkChatView project={project} workstream="main" /></MemoryRouter>;
  await act(async () => {
    root.render(refresh
      ? <ChatChromeProvider value={{ mode: 'docked', historyOpen: false, openHistory: () => {}, closeHistory: () => {}, refresh: true }}>{view}</ChatChromeProvider>
      : view);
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

/** Picks a file through the + button's input, as an open chat's composer does. */
async function pick(file: File) {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
  await flush();
}

const send = () => document.querySelector('form.chat-composer button[aria-label="Send"]') as HTMLButtonElement | null;
// Stop and Send sit in their own slot at the end (.chat-compose-end), so the ring before them never moves.
const actions = () => [...document.querySelectorAll('form.chat-composer .chat-compose-actions > button, form.chat-composer .chat-compose-actions > .chat-compose-end > button')].map(b => b.getAttribute('aria-label'));

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  sessionStorage.clear();
  mocks.history.mockReset();
  mocks.send.mockReset();
  mocks.send.mockResolvedValue({ queued: false, turnId: 't1' });
  mocks.interrupt.mockReset();
  mocks.mode = 'steer';
  mocks.order = [];
  mocks.send.mockImplementation(async (_p: string, _w: string, text: string) => { mocks.order.push(`send:${text}`); return { queued: false, turnId: 't1' }; });
  mocks.interrupt.mockImplementation(async (_p: string, _w: string, scope: string) => { mocks.order.push(`stop:${scope}`); return {}; });
  resetHeldForTests();
});

afterEach(() => { if (container?.isConnected) unmount(); });


async function enter(options: KeyboardEventInit = {}) {
  const input = document.querySelector('textarea.chat-input') as HTMLTextAreaElement;
  const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options });
  await act(async () => { input.dispatchEvent(event); });
  await flush();
  return event.defaultPrevented;
}

async function clickDelivery(label: string) {
  const button = document.querySelector<HTMLButtonElement>(`form.chat-composer button[aria-label="${label}"]`)!;
  await act(async () => { button.click(); });
  await flush();
}

const placeholder = () => (document.querySelector('textarea.chat-input') as HTMLTextAreaElement).placeholder;
const heldRows = () => [...document.querySelectorAll('.chat-held-text')].map(n => n.textContent);
const working = (live: boolean) => ({ ...historyOn('sonnet'), running: true, liveInput: live, sendsLive: true });

describe('SdkChatView composer: steer or queue', () => {
  it('leaves Shift+Enter to the textarea and keeps Enter and Queue delivery until the person\'s setting has loaded', async () => {
    mocks.mode = undefined;
    mocks.history.mockResolvedValue({ ...working(true), model: 'gpt-6.2-astra', backend: 'codex', codexSteer: true });
    await render();
    await type('next turn');
    expect(await enter({ shiftKey: true })).toBe(false);
    expect(await enter({ isComposing: true })).toBe(false);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(heldRows()).toEqual([]);
    expect(document.querySelector('textarea')?.value).toBe('next turn');
    await clickDelivery('Queue for the next turn (Shift+Alt+Enter)');
    expect(mocks.send.mock.calls[0].at(-1)).toEqual({ delivery: 'queue' });
    await type('adjust this turn');
    expect(await enter()).toBe(true);
    expect(mocks.order).toEqual(['send:next turn', 'send:adjust this turn']);
    expect(mocks.send.mock.calls[1]).not.toContainEqual({ delivery: 'queue' });
  });

  it('queues with Enter and steers with the explicit button when Queue is primary', async () => {
    mocks.mode = 'queue';
    mocks.history.mockResolvedValue({ ...working(true), model: 'gpt-6.2-astra', backend: 'codex', codexSteer: true });
    await render();
    await type('next turn');
    expect(await enter()).toBe(true);
    expect(mocks.send.mock.calls[0].at(-1)).toEqual({ delivery: 'queue' });
    await type('adjust this turn');
    await clickDelivery('Steer the running turn');
    expect(mocks.order).toEqual(['send:next turn', 'send:adjust this turn']);
    expect(mocks.send.mock.calls[1]).not.toContainEqual({ delivery: 'queue' });
  });

  it.each(['steer', 'queue'] as const)('queues with Shift+Alt+Enter when Enter is set to %s', async mode => {
    mocks.mode = mode;
    mocks.history.mockResolvedValue({ ...working(true), model: 'gpt-6.2-astra', backend: 'codex', codexSteer: true });
    await render();
    const chord = { shiftKey: true, altKey: true };
    expect(placeholder()).toContain('Shift+Alt+Enter queues');
    expect(await enter(chord)).toBe(true);
    expect(mocks.send).not.toHaveBeenCalled();

    await type('first line\nsecond line');
    expect(await enter({ ...chord, isComposing: true })).toBe(false);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(await enter(chord)).toBe(true);
    expect(mocks.order).toEqual(['send:first line\nsecond line']);
    expect(mocks.send.mock.calls[0].at(-1)).toEqual({ delivery: 'queue' });
  });

  it('leaves a Shift+Alt+Enter reporting key code 229 to the IME instead of queueing (legacy IME)', async () => {
    mocks.history.mockResolvedValue({ ...working(true), model: 'gpt-6.2-astra', backend: 'codex', codexSteer: true });
    await render();
    const chord = { shiftKey: true, altKey: true };
    expect(placeholder()).toContain('Shift+Alt+Enter queues');
    await type('composing now');
    // Some IMEs report key code 229 with isComposing false: the key finishes a composition, so the chord neither
    // queues nor blocks the IME. Dropping the keyCode guard would make this a queue.
    expect(await enter({ ...chord, isComposing: false, keyCode: 229 })).toBe(false);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(document.querySelector<HTMLTextAreaElement>('textarea.chat-input')!.value).toBe('composing now');
    // The same chord without the legacy code queues as usual.
    expect(await enter({ ...chord, keyCode: 13 })).toBe(true);
    expect(mocks.send.mock.calls[0].at(-1)).toEqual({ delivery: 'queue' });
    // And a plain Enter still sends.
    await type('now send');
    expect(await enter({ keyCode: 13 })).toBe(true);
    expect(mocks.order).toEqual(['send:composing now', 'send:now send']);
    expect(mocks.send.mock.calls[1]).not.toContainEqual({ delivery: 'queue' });
  });

  it('chat-codex-images-v1: steers a held screenshot into a live Codex turn where the box hands Codex images', async () => {
    mocks.history.mockResolvedValue({ ...working(true), model: 'gpt-6.2-astra', backend: 'codex', codexSteer: true, imageInput: true, codexImageInput: true });
    const held: HeldMessage = {
      id: 'a', text: 'look at this', files: [], boxFiles: [],
      images: [{ id: 'img1', mediaType: 'image/png', data: 'AAAA', src: 'data:image/png;base64,AAAA', name: 'shot.png' }],
    };
    setHeld('u1|p1|main', [held]);
    await render();
    expect(heldRows()).toEqual(['look at this']);
    await enter();
    // Steered in, not stopped first: Codex takes it mid-turn with its image.
    expect(mocks.order).toEqual(['send:look at this']);
    const call = mocks.send.mock.calls.at(-1)!;
    expect((call[3] as { mediaType: string }[]).map(i => i.mediaType)).toEqual(['image/png']);
  });

  it('chat-codex-images-v1: an image-only draft queues behind a running Codex turn, as a captioned one does', async () => {
    mocks.history.mockResolvedValue({ ...working(true), model: 'gpt-6.2-astra', backend: 'codex', codexSteer: true, imageInput: true, codexImageInput: true });
    await render();
    await pick(new File(['x'], 'shot.png', { type: 'image/png' }));
    await clickDelivery('Queue for the next turn (Shift+Alt+Enter)');
    const call = mocks.send.mock.calls.at(-1)!;
    expect(call[2]).toBe('');
    expect((call[3] as { mediaType: string }[]).map(i => i.mediaType)).toEqual(['image/png']);
    expect(call.at(-1)).toEqual({ delivery: 'queue' });
  });

  it('chat-codex-images-v1: an image-only draft queues rather than stopping a Codex turn that cannot take it live', async () => {
    // Enter under the steer preference, on a turn that reads nothing mid-turn: the captioned send queues it, and so must this.
    mocks.history.mockResolvedValue({ ...working(false), model: 'gpt-6.2-astra', backend: 'codex', codexSteer: true, imageInput: true, codexImageInput: true });
    await render();
    await pick(new File(['x'], 'shot.png', { type: 'image/png' }));
    await enter();
    expect(mocks.interrupt).not.toHaveBeenCalled();
    const call = mocks.send.mock.calls.at(-1)!;
    expect(call[2]).toBe('');
    expect((call[3] as { mediaType: string }[]).map(i => i.mediaType)).toEqual(['image/png']);
    expect(call.at(-1)).toEqual({ delivery: 'queue' });
  });

  it('chat-codex-images-v1: a queued screenshot Stop drops comes back Not sent with its image, and sends with it', async () => {
    mocks.history.mockResolvedValue({ ...working(true), model: 'gpt-6.2-astra', backend: 'codex', codexSteer: true, imageInput: true, codexImageInput: true });
    await render();
    await pick(new File(['x'], 'shot.png', { type: 'image/png' }));
    await clickDelivery('Queue for the next turn (Shift+Alt+Enter)');
    expect(mocks.send.mock.calls.at(-1)!.at(-1)).toEqual({ delivery: 'queue' });
    // Its pending bubble holds the image this browser sent; Stop's answer carries only the text.
    mocks.interrupt.mockResolvedValueOnce({ interrupted: true, dropped: [''] } as never);
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    await flush();
    const row = document.querySelector('.sdk-unsent') as HTMLElement;
    expect(row.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,aGVsbG8=');
    expect(row.querySelector('.sdk-user-bubble')).toBeNull();
    await act(async () => { row.querySelector<HTMLButtonElement>('.sdk-unsent-send')!.click(); });
    await flush();
    const again = mocks.send.mock.calls.at(-1)!;
    expect(again[2]).toBe('');
    expect((again[3] as { mediaType: string }[]).map(i => i.mediaType)).toEqual(['image/png']);
    expect(again).not.toContainEqual({ delivery: 'queue' });
  });

  it('steers into a live Claude turn without stopping it', async () => {
    mocks.history.mockResolvedValue(working(true));
    await render();
    expect(placeholder()).toContain('(it reads this at its next step)');
    mocks.send.mockImplementationOnce(async (_p: string, _w: string, text: string) => { mocks.order.push(`send:${text}`); return { queued: false, live: true, turnId: 't1' }; });
    await type('use the other API');
    expect(await enter({ shiftKey: true, altKey: true })).toBe(false);
    expect(mocks.send).not.toHaveBeenCalled();
    await enter();
    expect(mocks.order).toEqual(['send:use the other API']);
    // Taken by the running turn: its bubble says so instead of "queued".
    expect([...document.querySelectorAll('.sdk-user-note')].map(n => n.textContent)).toEqual(['sent · it reads this at its next step']);
  });

  it('never stops a turn that takes nothing mid-turn: it sends, and the box holds it as the next turn', async () => {
    mocks.history.mockResolvedValue(working(false));
    await render();
    expect(placeholder()).toContain('(sent after this turn)');
    mocks.send.mockImplementationOnce(async (_p: string, _w: string, text: string) => { mocks.order.push(`send:${text}`); return { queued: true, position: 1 }; });
    await type('then do this');
    await enter();
    expect(mocks.order).toEqual(['send:then do this']);
    expect(mocks.interrupt).not.toHaveBeenCalled();
    expect([...document.querySelectorAll('.sdk-user-note')].map(n => n.textContent)).toEqual(['queued · sent after this turn']);
  });

  it('shows a steer as sending until the box answers, then queued', async () => {
    mocks.history.mockResolvedValue(working(false));
    await render();
    let answer: (v: unknown) => void = () => {};
    mocks.send.mockImplementationOnce(() => new Promise(r => { answer = r; }));
    await type('then this');
    await enter();
    expect([...document.querySelectorAll('.sdk-user-note')].map(n => n.textContent)).toEqual(['sending']);
    await act(async () => { answer({ queued: true, position: 1 }); });
    await flush();
    expect([...document.querySelectorAll('.sdk-user-note')].map(n => n.textContent)).toEqual(['queued · sent after this turn']);
  });

  it('queues while it works, lists each message, removes one, and Enter on an empty composer sends the rest now', async () => {
    mocks.mode = 'queue';
    mocks.history.mockResolvedValue(working(false));
    await render();
    expect(placeholder()).toContain('(queued until this turn ends)');
    await type('first');
    await enter();
    await type('second');
    await enter();
    await type('third');
    await enter();
    expect(mocks.order).toEqual([]);
    expect(heldRows()).toEqual(['first', 'second', 'third']);
    expect((document.querySelector('textarea.chat-input') as HTMLTextAreaElement).value).toBe('');
    // The trash asks first (HeldMessages' delete), and the queue is paused while it is open.
    await act(async () => { (document.querySelector('button[aria-label="Delete queued message 2: second"]') as HTMLButtonElement).click(); });
    await flush();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('second');
    await act(async () => { ([...document.querySelectorAll('[role="dialog"] button')] as HTMLButtonElement[]).find(b => b.textContent === 'Delete')!.click(); });
    await flush();
    expect(heldRows()).toEqual(['first', 'third']);
    await enter();
    expect(mocks.order).toEqual(['send:first\n\nthird']);
    expect(heldRows()).toEqual([]);
  });

  it('sends what was held when the turn ends on its own', async () => {
    mocks.mode = 'queue';
    mocks.history.mockResolvedValue(working(true));
    await render();
    await type('after this');
    await enter();
    expect(heldRows()).toEqual(['after this']);
    const turnEnd = async () => {
      await act(async () => { for (const fn of mocks.frames) fn({ type: 'chat', projectId: 'p1', workstream: 'main', turnId: null, event: { type: 'turn-end' } }); });
      await flush();
    };
    await turnEnd();
    expect(mocks.order).toEqual(['send:after this']);
    expect(heldRows()).toEqual([]);
  });

  it('drains two held goals as separate sends, the later one as the next turn so it cannot edit the first (Devin, #2205)', async () => {
    mocks.mode = 'queue';
    mocks.history.mockResolvedValue(working(true));
    await render();
    await type('/goal Run the integration suite');
    await enter();
    await type('/goal Check the release notes');
    await enter();
    expect(heldRows()).toEqual(['/goal Run the integration suite', '/goal Check the release notes']);
    await act(async () => { for (const fn of mocks.frames) fn({ type: 'chat', projectId: 'p1', workstream: 'main', turnId: null, event: { type: 'turn-end' } }); });
    await flush();
    await flush();
    expect(mocks.order).toEqual(['send:/goal Run the integration suite', 'send:/goal Check the release notes']);
    // The first may start the turn; the second goes to the box as the next turn, never into the one just started.
    expect(mocks.send.mock.calls[0].at(-1)).not.toEqual({ delivery: 'queue' });
    expect(mocks.send.mock.calls[1].at(-1)).toEqual({ delivery: 'queue' });
  });

  it('checks each message it will send, not all held joined: an image either side of a goal is no fifth image (Devin, #2205)', async () => {
    mocks.mode = 'queue';
    mocks.history.mockResolvedValue({ ...working(true), imageInput: true });
    const shot = (n: number) => ({ id: `img-${n}`, mediaType: 'image/png', data: 'AAAA', src: 'data:image/png;base64,AAAA', name: `shot-${n}.png` });
    // Four images held, then a goal, then a draft with one more: three sends, none over the limit.
    setHeld('u1|p1|main', [
      { id: 'a', text: 'the shots', images: [shot(1), shot(2), shot(3), shot(4)], files: [], boxFiles: [] },
      { id: 'b', text: '/goal Run the integration suite', images: [], files: [], boxFiles: [] },
    ]);
    await render();
    await type('and this one');
    await pick(new File(['x'], 'side.png', { type: 'image/png' }));
    await enter();
    expect(document.body.textContent).not.toContain('One message takes at most');
    expect(heldRows()).toEqual(['the shots', '/goal Run the integration suite', 'and this one']);
    await act(async () => { for (const fn of mocks.frames) fn({ type: 'chat', projectId: 'p1', workstream: 'main', turnId: null, event: { type: 'turn-end' } }); });
    await flush();
    await flush();
    await flush();
    expect(mocks.send.mock.calls.map(c => [c[2], (c[3] as unknown[]).length])).toEqual([
      ['the shots', 4], ['/goal Run the integration suite', 0], ['and this one', 1],
    ]);
  });

  it('keeps what was held when the person stops the turn', async () => {
    mocks.mode = 'queue';
    mocks.history.mockResolvedValue(working(true));
    await render();
    await type('maybe later');
    await enter();
    const stop = document.querySelector('form.chat-composer button[aria-label="Stop"]') as HTMLButtonElement;
    await act(async () => { stop.click(); });
    await flush();
    await act(async () => { for (const fn of mocks.frames) fn({ type: 'chat', projectId: 'p1', workstream: 'main', turnId: null, event: { type: 'turn-end' } }); });
    await flush();
    expect(mocks.order).toEqual(['stop:all']);
    expect(heldRows()).toEqual(['maybe later']);
  });

  it('sends held messages with what is typed, in order, once the agent is not working', async () => {
    mocks.mode = 'queue';
    mocks.history.mockResolvedValue(working(true));
    await render();
    await type('held one');
    await enter();
    expect(heldRows()).toEqual(['held one']);
    unmount();
    mocks.history.mockResolvedValue(historyOn('sonnet'));
    await render();
    // Kept across switching chats; nothing sent on its own when the turn ended while away.
    expect(heldRows()).toEqual(['held one']);
    expect(mocks.order).toEqual([]);
    await type('and this');
    await enter();
    expect(mocks.order).toEqual(['send:held one\n\nand this']);
  });

  it('refuses to queue what the joined message could not carry, and a refused steer stops nothing', async () => {
    mocks.mode = 'queue';
    mocks.history.mockResolvedValue(working(false));
    await render();
    await type('a'.repeat(60_000));
    await enter();
    expect(heldRows()).toHaveLength(1);
    await type('b'.repeat(60_000));
    await enter();
    expect(heldRows()).toHaveLength(1);
    expect(document.body.textContent).toContain('over the 100,000 a message can be');
    unmount();
    // Steer now, with that one still held: the joined send is still too long, so the turn isn't stopped for it.
    mocks.mode = 'steer';
    await render();
    await type('b'.repeat(60_000));
    await enter();
    expect(mocks.order).toEqual([]);
    expect(heldRows()).toHaveLength(1);
  });

  it('keeps an attachment-only row a reload could not keep, and sends the rest', async () => {
    mocks.mode = 'queue';
    sessionStorage.setItem('termag.chat.held.u1|p1|main', JSON.stringify([{ id: 'a', text: '', attachments: 1 }, { id: 'b', text: 'still here', attachments: 0 }]));
    mocks.history.mockResolvedValue(historyOn('sonnet'));
    await render();
    expect(heldRows()).toEqual(['1 attachment', 'still here']);
    await enter();
    expect(mocks.order).toEqual(['send:still here']);
    expect(heldRows()).toEqual(['1 attachment']);
  });

  it('holds a queued image back under a GPT pick: nothing is stopped or sent for it (Devin on #1998)', async () => {
    // Queued under a Claude pick while the agent works, then GPT picked: the composer holds nothing, so only the held
    // list's image would go. Enter, the list's Send now and a turn ending on its own all refuse it, as the composer does.
    mocks.mode = 'queue';
    localStorage.setItem('termag.chatModel.p1|main', 'codex:gpt-5.5');
    const held: HeldMessage = {
      id: 'a', text: 'look at this', files: [], boxFiles: [],
      images: [{ id: 'img1', mediaType: 'image/png', data: 'AAAA', src: 'data:image/png;base64,AAAA', name: 'shot.png' }],
    };
    setHeld('u1|p1|main', [held]);
    mocks.history.mockResolvedValue(working(false));
    await render();
    expect(heldRows()).toEqual(['look at this']);
    await enter();
    expect(mocks.order).toEqual([]);
    expect(document.body.textContent).toContain("This box can't give GPT models images yet");
    expect(heldRows()).toEqual(['look at this']);
    // The turn ending on its own sends it no more than Enter does.
    await act(async () => { for (const fn of mocks.frames) fn({ type: 'chat', projectId: 'p1', workstream: 'main', turnId: null, event: { type: 'turn-end' } }); });
    await flush();
    expect(mocks.order).toEqual([]);
    expect(heldRows()).toEqual(['look at this']);
  });

  it('keeps what was held when another view stops the turn', async () => {
    mocks.mode = 'queue';
    mocks.history.mockResolvedValue(working(true));
    await render();
    await type('not yet');
    await enter();
    await act(async () => { for (const fn of mocks.frames) fn({ type: 'chat', projectId: 'p1', workstream: 'main', turnId: null, event: { type: 'turn-end', signal: 'SIGINT' } }); });
    await flush();
    expect(mocks.order).toEqual([]);
    expect(heldRows()).toEqual(['not yet']);
  });

  it('keeps the old queueing until the person\'s setting has loaded', async () => {
    mocks.mode = undefined;
    mocks.history.mockResolvedValue(working(false));
    await render();
    expect(placeholder()).toContain('(sent after this turn)');
    await type('later');
    await enter();
    expect(mocks.order).toEqual(['send:later']);
    expect(document.querySelector('.chat-held')).toBeNull();
  });
});
