// @vitest-environment jsdom
// A side panel's file sends its page comments to the conversation beside it (PanelComposer.tsx): the threads
// added in the panel's Comments come as cards in the panel's own composer, which sends through that chat's handle
// (CommentsCard.tsx useBesideChatHandle), never a second chat hook.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../types';

const mocks = vi.hoisted(() => ({
  history: vi.fn(),
  send: vi.fn(),
  pcSend: vi.fn(),
  pcUnsend: vi.fn(),
  noBoxes: [] as unknown[],
  flags: {} as Record<string, unknown>,
  spaces: [] as Array<{ name: string; role?: string }>,
  targets: [] as unknown[],
}));

vi.mock('../../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  chatApi: { history: mocks.history, send: mocks.send, reclaim: vi.fn(), interrupt: vi.fn(), openInTerminal: vi.fn(), trust: vi.fn() },
  activityApi: { heartbeat: () => Promise.resolve() },
  visitsApi: { record: () => Promise.resolve() },
  pageCommentsApi: { send: mocks.pcSend, unsend: mocks.pcUnsend },
}));
vi.mock('../../contexts/ProjectContext', async importOriginal => ({
  ...(await importOriginal<typeof import('../../contexts/ProjectContext')>()),
  useProjects: () => ({ settleProjectClone: vi.fn(), reloadProjects: vi.fn() }),
}));
vi.mock('../../services/boxFeed', () => ({
  boxFeed: { subscribe: () => () => {}, getSnapshot: () => mocks.noBoxes, hasLoaded: () => true, isGone: () => false, lookFor: () => {} },
}));
vi.mock('../../chat/chatEvents', () => ({
  chatEvents: { subscribe: () => () => {}, subscribeReconnect: () => () => {} },
}));
vi.mock('../../chat/ClaudeLoginCard', () => ({ ClaudeLoginCard: () => null }));
vi.mock('../../flags', async () => {
  const actual = await vi.importActual<typeof import('../../flags')>('../../flags');
  return { ...actual, useFlag: (key: string, fallback: unknown) => (key in mocks.flags ? mocks.flags[key] : fallback) };
});
// The space the panel's file is in, as the card reads it (canComposeIn), and an empty sidebar for the rest of the view.
vi.mock('./simpleData', async importOriginal => {
  const actual = await importOriginal<typeof import('./simpleData')>();
  return { ...actual, useSimpleDataIfAny: () => ({
    spaces: { loaded: true, current: true, spaces: mocks.spaces }, items: { noteSent: () => {}, pick: () => {}, open: () => {}, state: { items: [] } },
    rows: [], live: new Map(), setupOf: new Map(), links: [], activeTab: null, itemsShown: true,
  }) };
});

// Your sessions in the file's space, as both To: menus list them (FileChat.tsx useFileChatTargets, tested there).
vi.mock('./FileChat', async importOriginal => ({
  ...(await importOriginal<typeof import('./FileChat')>()),
  useFileChatTargets: () => mocks.targets,
}));

const css = globalThis as { CSS?: { escape?: (s: string) => string } };
css.CSS ??= {};
css.CSS.escape ??= (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, c => `\\${c}`);

import { SdkChatView } from './SdkChatView';
import { PanelComposer, resetPanelDrafts } from './PanelComposer';
import { panelDraftKey } from '../../chat/panelDrafts';
import { FLAGS } from '../../flags';
import { addToBatch, resetBatches, showBesideChat, useBatch, useBatchComposer, useBesideChat, usePageQuote } from '../../pageComments/sendBatch';

const project = {
  id: 'p1', name: 'web', instanceId: null, repoUrl: null, setupStatus: 'ready', setupError: null, role: 'owner', workflows: [], workstreams: [],
} as unknown as Project;

const history = {
  chatKey: 'p1--main', workstream: 'main', sessionId: 's1', running: false, queued: 0, checkoutReady: true,
  entries: [], turns: [], model: 'sonnet', trust: { trusted: true, reason: 'trusted', mode: 'bypassPermissions' }, canTrust: true,
};

const thread = (id: string) => ({ id, label: `“${id}”`, who: 'Hal Brook', body: `about ${id}`, replies: 0, heading: 'Rollout' });
const pick = (...ids: string[]) => act(() => { addToBatch({ space: 'docs', path: 'plans/plan.md', threads: ids.map(thread), writerBox: null }); });

// What the panel's Comments reads: whether a composer takes the batch, and the batch.
const probe = { composer: false, batch: null as ReturnType<typeof useBatch>, other: null as ReturnType<typeof useBatch>, chat: null as ReturnType<typeof useBesideChat> };
function Probe() {
  probe.composer = useBatchComposer('docs');
  probe.batch = useBatch('docs', 'plans/plan.md');
  probe.other = useBatch('docs', 'plans/other.md');
  probe.chat = useBesideChat('p1', 'main');
  return null;
}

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
    root.render(<MemoryRouter><SdkChatView project={project} workstream="main" /><PanelComposer projectId="p1" workstream="main" file={{ space: 'docs', path: 'plans/plan.md' }} /><Probe /></MemoryRouter>);
  });
  await flush();
}

async function type(text: string, box = input()) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

// The panel composer's comment cards (QuoteReply.tsx CommentCards), the line saying why a send didn't go, its box and
// Send; and the conversation's own composer box, which a send from the panel leaves alone.
const panel = () => document.querySelector<HTMLElement>('.chat-panel-composer');
const cards = () => [...document.querySelectorAll<HTMLElement>('.chat-panel-composer .chat-quote-comment')];
const alert = () => document.querySelector<HTMLElement>('.chat-panel-composer .chat-composer-note[role="alert"]');
const sendButton = () => document.querySelector<HTMLButtonElement>('.chat-panel-composer button[aria-label="Send (Enter)"]');
const input = () => document.querySelector<HTMLTextAreaElement>('.chat-panel-composer textarea.chat-input')!;
const mainInput = () => document.querySelector<HTMLTextAreaElement>('.chat-conv textarea.chat-input')!;

let hide: (() => void) | null = null;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  sessionStorage.clear();
  resetBatches();
  resetPanelDrafts();
  mocks.flags = { [FLAGS.pageCommentsSend]: true };
  mocks.spaces = [{ name: 'docs', role: 'editor' }];
  mocks.targets = [];
  mocks.history.mockReset();
  mocks.history.mockResolvedValue(history);
  mocks.send.mockReset();
  mocks.send.mockResolvedValue({ queued: false, turnId: 't1' });
  mocks.pcSend.mockReset();
  mocks.pcSend.mockResolvedValue({ batch: 'b1', threads: [], skipped: [], message: 'COMMENTS MESSAGE' });
  mocks.pcUnsend.mockReset();
  mocks.pcUnsend.mockResolvedValue({ threads: [] });
  hide = null;
});

afterEach(() => {
  hide?.();
  if (container?.isConnected) { act(() => root.unmount()); container.remove(); }
});

describe('a side panel file sends its comments to the chat beside it from its own composer', () => {
  it('takes the batch, shows it as cards in the panel\'s composer, and sends it with what\'s typed to this chat', async () => {
    hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
    await render();
    // The panel's composer takes the batch, so its Comments offers Add; nothing shows until a thread is added.
    expect(probe.composer).toBe(true);
    expect(panel()).toBeNull();
    await type('my own draft', mainInput());
    await pick('t1', 't2');
    expect(cards()).toHaveLength(2);
    // None in the conversation's own composer: the cards are the panel's.
    expect(document.querySelectorAll('.chat-conv .chat-quote-comment')).toHaveLength(0);
    expect(input().placeholder).toBe('Anything else…');
    expect(panel()?.querySelector('.chat-panel-composer-to')?.textContent).toBe('To: This chat');
    await type('Fix these first');
    await act(async () => { sendButton()!.click(); });
    await flush();
    expect(mocks.pcSend).toHaveBeenCalledTimes(1);
    expect(mocks.pcSend.mock.calls[0].slice(0, 4)).toEqual(['docs', 'plans/plan.md', ['t1', 't2'], expect.objectContaining({ projectId: 'p1', workstream: 'main' })]);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0].slice(0, 3)).toEqual(['p1', 'main', 'Fix these first\n\nCOMMENTS MESSAGE']);
    // Its send id is the batch's, which settles the threads at the turn's end.
    expect(mocks.send.mock.calls[0][6]).toBe('b1');
    expect(probe.batch).toBeNull();
    // Gone with nothing left to send; the conversation's draft is as it was.
    expect(panel()).toBeNull();
    expect(mainInput().value).toBe('my own draft');
  });

  it('keeps what is typed in the panel across a remount', async () => {
    hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
    await render();
    await pick('t1');
    await type('half a thought');
    act(() => root.unmount());
    container.remove();
    await render();
    expect(input().value).toBe('half a thought');
  });

  it('keeps what is typed in the panel through a reload (Devin, #2807)', async () => {
    hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
    await render();
    await pick('t1');
    await type('Update the rollout dates first');
    act(() => root.unmount());
    container.remove();
    // A fresh page: nothing held in memory, only what the browser stored.
    resetPanelDrafts();
    await render();
    expect(input().value).toBe('Update the rollout dates first');
  });

  it('sends once on two quick Enters, and a tab shown again mid-send waits for it, then clears (Bugbot, #2807)', async () => {
    let answer: (v: unknown) => void = () => {};
    mocks.pcSend.mockReturnValueOnce(new Promise(r => { answer = r; }));
    hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
    await render();
    await pick('t1');
    await type('a note');
    const enter = () => input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await act(async () => { enter(); enter(); });
    // The tab shown again while the first is on its way: its Send waits too.
    act(() => root.unmount());
    container.remove();
    await render();
    expect(sendButton()!.disabled).toBe(true);
    expect(input().value).toBe('a note');
    await act(async () => { sendButton()!.click(); enter(); });
    await act(async () => { answer({ batch: 'b1', threads: [], skipped: [], message: 'COMMENTS MESSAGE' }); });
    await flush();
    expect(mocks.pcSend).toHaveBeenCalledTimes(1);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(panel()).toBeNull();
    expect(localStorage.getItem(`termag.chat.draft.${panelDraftKey('', 'p1', 'main', 'docs', 'plans/plan.md')}`)).toBeNull();
  });

  it('says why a send did not go on a file tab shown again while it was on its way (Bugbot, #2807)', async () => {
    let refuse: (e: unknown) => void = () => {};
    mocks.send.mockReturnValueOnce(new Promise((_, r) => { refuse = r; }));
    hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
    await render();
    await pick('t1');
    await type('a note');
    await act(async () => { sendButton()!.click(); });
    await flush();
    act(() => root.unmount());
    container.remove();
    await render();
    await act(async () => { refuse(new Error('offline')); });
    await flush();
    expect(mocks.pcUnsend).toHaveBeenCalledWith('docs', 'b1');
    expect(alert()?.textContent).toMatch(/^Couldn't send to .+\. Try again\.$/);
    expect(input().value).toBe('a note');
    // And still, on the tab shown once more.
    act(() => root.unmount());
    container.remove();
    await render();
    expect(alert()?.textContent).toMatch(/^Couldn't send to /);
  });

  it('leaves what another tab typed while a send was on its way, whether it went or not (Devin, #2807)', async () => {
    const key = `termag.chat.draft.${panelDraftKey('', 'p1', 'main', 'docs', 'plans/plan.md')}`;
    const otherTab = (text: string) => act(() => {
      localStorage.setItem(key, text);
      window.dispatchEvent(new StorageEvent('storage', { key }));
    });
    let answer: (v: unknown) => void = () => {};
    mocks.pcSend.mockReturnValueOnce(new Promise(r => { answer = r; }));
    hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
    await render();
    await pick('t1');
    await type('a note');
    await act(async () => { sendButton()!.click(); });
    otherTab('a note, and the dates');
    await act(async () => { answer({ batch: 'b1', threads: [], skipped: [], message: 'COMMENTS MESSAGE' }); });
    await flush();
    expect(mocks.send.mock.calls[0][2]).toBe('a note\n\nCOMMENTS MESSAGE');
    expect(localStorage.getItem(key)).toBe('a note, and the dates');
    // One that fails puts back nothing over it either.
    let refuse: (e: unknown) => void = () => {};
    mocks.send.mockReturnValueOnce(new Promise((_, r) => { refuse = r; }));
    await pick('t2');
    await act(async () => { sendButton()!.click(); });
    await flush();
    otherTab('newer still');
    await act(async () => { refuse(new Error('offline')); });
    await flush();
    expect(alert()?.textContent).toMatch(/^Couldn't send to /);
    expect(input().value).toBe('newer still');
  });

  it('a send still on its way when another file\'s batch replaces it leaves that batch alone (Bugbot, #2807)', async () => {
    let answer: (v: unknown) => void = () => {};
    mocks.pcSend.mockReturnValueOnce(new Promise(r => { answer = r; }));
    hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
    await render();
    await pick('t1');
    await act(async () => { sendButton()!.click(); });
    act(() => { addToBatch({ space: 'docs', path: 'plans/other.md', threads: [thread('t9')], writerBox: null }); });
    await act(async () => { answer({ batch: 'b1', threads: [], skipped: [], message: 'COMMENTS MESSAGE' }); });
    await flush();
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(probe.other?.threads.map(t => t.id)).toEqual(['t9']);
  });

  it('sends nothing to another chat, and a panel hidden or showing another chat gives the batch no composer', async () => {
    hide = showBesideChat('p1', 'other', { space: 'docs', path: 'plans/plan.md' });
    await render();
    await pick('t1');
    expect(probe.composer).toBe(false);
    expect(cards()).toHaveLength(0);
    hide();
    hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
    await flush();
    expect(probe.composer).toBe(true);
    expect(cards().length).toBeGreaterThan(0);
    hide();
    hide = null;
    await flush();
    expect(probe.composer).toBe(false);
    expect(cards()).toHaveLength(0);
    // The picked threads wait for a composer that takes them.
    expect(probe.batch?.threads.map(t => t.id)).toEqual(['t1']);
  });

  it('does nothing with the flag off, or for a viewer of the space', async () => {
    mocks.flags = { [FLAGS.pageCommentsSend]: false };
    hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
    await render();
    await pick('t1');
    expect(probe.composer).toBe(false);
    expect(cards()).toHaveLength(0);
    act(() => root.unmount());
    container.remove();
    mocks.flags = { [FLAGS.pageCommentsSend]: true };
    mocks.spaces = [{ name: 'docs', role: 'viewer' }];
    await render();
    expect(probe.composer).toBe(false);
    expect(cards()).toHaveLength(0);
  });

  it('keeps the card and the note when the chat refuses, saying to open the file in the main panel', async () => {
    mocks.pcSend.mockRejectedValue({ response: { data: { code: 'session_not_found' } } });
    hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
    await render();
    await pick('t1');
    await type('a note');
    await act(async () => { sendButton()!.click(); });
    await flush();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(alert()?.textContent).toBe('This chat can\'t take your message. Open the file in the main panel to pick another session.');
    expect(input().value).toBe('a note');
    expect(probe.batch?.threads.map(t => t.id)).toEqual(['t1']);
  });

  it('keeps the cards and the box when the threads can\'t be sent', async () => {
    mocks.pcSend.mockRejectedValueOnce({ response: { data: { code: 'nothing_to_send' } } });
    hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
    await render();
    await pick('t1');
    await type('a note');
    await act(async () => { sendButton()!.click(); });
    await flush();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(alert()?.textContent).toContain('resolved or sent meanwhile');
    expect(cards()).toHaveLength(1);
    expect(input().value).toBe('a note');
  });

  it('takes the mark back and keeps the cards and the box when the chat send itself fails, leaving the conversation\'s draft alone', async () => {
    mocks.send.mockRejectedValueOnce(new Error('offline'));
    hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
    await render();
    await pick('t1');
    await type('a note');
    await act(async () => { sendButton()!.click(); });
    await flush();
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.pcUnsend).toHaveBeenCalledWith('docs', 'b1');
    expect(cards()).toHaveLength(1);
    expect(input().value).toBe('a note');
    expect(alert()?.textContent).toMatch(/^Couldn't send to .+\. Try again\.$/);
    expect(mainInput().value).toBe('');
  });

  it('publishes its send beside the panel while it takes the file\'s comments, and withdraws it after', async () => {
    hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
    await render();
    expect(probe.chat).toMatchObject({ running: false, ready: true });
    // The handle's send is this chat's, with the batch's id, and no second chat hook; it goes past this composer,
    // whose draft stays as it is, sent or not.
    await type('my own draft', mainInput());
    let went = false;
    await act(async () => { went = await probe.chat!.send(undefined, 'from the panel', 'b9'); });
    expect(went).toBe(true);
    expect(mocks.send.mock.calls[0].slice(0, 3)).toEqual(['p1', 'main', 'from the panel']);
    expect(mocks.send.mock.calls[0][6]).toBe('b9');
    expect(mainInput().value).toBe('my own draft');
    mocks.send.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { went = await probe.chat!.send(undefined, 'again', 'b10'); });
    await flush();
    expect(went).toBe(false);
    expect(mainInput().value).toBe('my own draft');
    // Nor does it say why on this composer's line: that's the panel's to say (Bugbot, #2805).
    expect(document.querySelector('.chat-conv')?.textContent).not.toMatch(/offline|Send failed/);
    act(() => { hide?.(); hide = null; });
    expect(probe.chat).toBeNull();
  });

  it('publishes no send for a viewer of the space, or with the flag off', async () => {
    mocks.spaces = [{ name: 'docs', role: 'viewer' }];
    hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
    await render();
    expect(probe.chat).toBeNull();
    act(() => root.unmount());
    container.remove();
    mocks.spaces = [{ name: 'docs', role: 'editor' }];
    mocks.flags = {};
    await render();
    expect(probe.chat).toBeNull();
  });

  it('holds the batch while this chat is working', async () => {
    mocks.history.mockResolvedValue({ ...history, running: true });
    hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
    await render();
    await pick('t1');
    await act(async () => { input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    await flush();
    expect(mocks.pcSend).not.toHaveBeenCalled();
    expect(alert()?.textContent).toMatch(/is still working\. Send these once it's done\.$/);
    // Its handle says so too, for the panel's composer.
    expect(probe.chat?.running).toBe(true);
  });
  describe('To: (5/7)', () => {
    const session = (projectId: string, workstream: string, name: string, glyph = 'idle', state = 'Idle') => ({
      projectId, workstream, name, order: 0, activeAt: 0, tab: `${projectId}-${workstream}`, glyph, state, where: 'web', titled: false,
    });
    const here = session('p1', 'main', 'web');
    const toButton = () => document.querySelector<HTMLButtonElement>('.chat-panel-composer button.chat-panel-composer-to');
    const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map(i => i.textContent);
    const choose = async (name: string) => {
      await act(async () => { toButton()!.click(); });
      await act(async () => { [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(i => i.textContent?.includes(name))!.click(); });
      await flush();
    };

    it('says This chat, with no menu, while the chat beside is your only session in the space', async () => {
      mocks.targets = [here];
      hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
      await render();
      await pick('t1');
      expect(toButton()).toBeNull();
      expect(panel()?.querySelector('.chat-panel-composer-to')?.textContent).toBe('To: This chat');
    });

    it('picks another of your sessions in the space, and sends the batch there, past this chat and its composer', async () => {
      mocks.targets = [here, session('p2', 'ws2', 'plan-writer')];
      hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
      await render();
      await type('my own draft', mainInput());
      await pick('t1');
      expect(toButton()?.textContent).toBe('To: This chat');
      await act(async () => { toButton()!.click(); });
      // This chat first, then your other sessions; the chat beside isn't listed twice.
      expect(items()).toEqual(['✓ This chat', 'plan-writer · Idle']);
      await act(async () => { [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(i => i.textContent?.includes('plan-writer'))!.click(); });
      await flush();
      expect(toButton()?.textContent).toBe('To: plan-writer');
      await type('Fix these first');
      await act(async () => { sendButton()!.click(); });
      await flush();
      expect(mocks.pcSend.mock.calls[0].slice(0, 4)).toEqual(['docs', 'plans/plan.md', ['t1'], { projectId: 'p2', workstream: 'ws2', name: 'plan-writer' }]);
      expect(mocks.send).toHaveBeenCalledTimes(1);
      // As its own send, under the batch's id, which settles the threads at that turn's end.
      // As Queue, so the box keeps it for a turn of its own, never one already open there (Devin, Bugbot, #2808).
      expect(mocks.send.mock.calls[0]).toEqual(['p2', 'ws2', 'Fix these first\n\nCOMMENTS MESSAGE', [], undefined, undefined, 'b1', { delivery: 'queue' }]);
      expect(panel()).toBeNull();
      expect(mainInput().value).toBe('my own draft');
    });

    it('holds the batch while the picked session works, and takes the marks back when its send fails', async () => {
      mocks.targets = [here, session('p2', 'ws2', 'plan-writer', 'working', 'Working')];
      hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
      await render();
      await pick('t1');
      await choose('plan-writer');
      await type('a note');
      await act(async () => { sendButton()!.click(); });
      await flush();
      expect(mocks.pcSend).not.toHaveBeenCalled();
      expect(alert()?.textContent).toBe("plan-writer is still working. Send these once it's done.");
      mocks.targets = [here, session('p2', 'ws2', 'plan-writer')];
      mocks.send.mockRejectedValueOnce(new Error('offline'));
      await type('a note, again');
      await act(async () => { sendButton()!.click(); });
      await flush();
      expect(mocks.send.mock.calls[0].slice(0, 2)).toEqual(['p2', 'ws2']);
      expect(mocks.pcUnsend).toHaveBeenCalledWith('docs', 'b1');
      expect(alert()?.textContent).toBe("Couldn't send to plan-writer. Try again.");
      expect(cards()).toHaveLength(1);
      expect(input().value).toBe('a note, again');
    });

    it('takes the marks back when the box says the turn never started (Devin, #2808)', async () => {
      mocks.targets = [here, session('p2', 'ws2', 'plan-writer')];
      mocks.send.mockResolvedValueOnce({ queued: false, notStarted: true });
      hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
      await render();
      await pick('t1');
      await choose('plan-writer');
      await type('a note');
      await act(async () => { sendButton()!.click(); });
      await flush();
      expect(mocks.pcUnsend).toHaveBeenCalledWith('docs', 'b1');
      expect(alert()?.textContent).toBe("Couldn't send to plan-writer. Try again.");
      expect(cards()).toHaveLength(1);
      expect(input().value).toBe('a note');
    });

    it('keeps the pick across a remount, and goes back to This chat once that session has left the space', async () => {
      mocks.targets = [here, session('p2', 'ws2', 'plan-writer')];
      hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
      await render();
      await pick('t1');
      await choose('plan-writer');
      act(() => root.unmount());
      container.remove();
      await render();
      expect(toButton()?.textContent).toBe('To: plan-writer');
      mocks.targets = [here, session('p3', 'ws3', 'reviewer')];
      await type('now');
      expect(toButton()?.textContent).toBe('To: This chat');
      await act(async () => { sendButton()!.click(); });
      await flush();
      expect(mocks.pcSend.mock.calls[0][3]).toEqual(expect.objectContaining({ projectId: 'p1', workstream: 'main' }));
    });
  });
  describe('quotes of the page (6/7)', () => {
    let quote: ((text: string) => void) | null = null;
    function QuoteProbe() { quote = usePageQuote('docs', 'plans/plan.md'); return null; }
    const quoteRoot = () => { const r = createRoot(document.createElement('div')); act(() => r.render(<QuoteProbe />)); return r; };
    const quoteCards = () => [...document.querySelectorAll<HTMLElement>('.chat-panel-composer .chat-quote:not(.chat-quote-comment)')];
    const replyBox = () => document.querySelector<HTMLTextAreaElement>('.chat-panel-composer textarea.chat-quote-reply')!;

    it('takes a quote only while it sits beside this chat', async () => {
      const r = quoteRoot();
      await render();
      expect(quote).toBeNull();
      act(() => root.unmount());
      container.remove();
      hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
      await render();
      expect(quote).not.toBeNull();
      act(() => r.unmount());
    });

    it('stacks the quote before the comments, and sends it with its reply, then what is typed, then the comments', async () => {
      const r = quoteRoot();
      hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
      await render();
      await act(async () => { quote!('Flip checkout-v2-enabled off'); });
      await pick('t1');
      expect(quoteCards()).toHaveLength(1);
      expect(cards()).toHaveLength(1);
      // One numbering: the page counts the comment after the quote.
      expect([...document.querySelectorAll('.chat-panel-composer .chat-quote-n')].map(e => e.textContent)).toEqual(['1', '2']);
      await type('Say who flips it.', replyBox());
      await type('And soon.');
      await act(async () => { sendButton()!.click(); });
      await flush();
      expect(mocks.send.mock.calls[0][2]).toBe('> Flip checkout-v2-enabled off\n\nSay who flips it.\n\nAnd soon.\n\nCOMMENTS MESSAGE');
      expect(mocks.send.mock.calls[0][6]).toBe('b1');
      expect(panel()).toBeNull();
      act(() => r.unmount());
    });

    it('sends quotes alone to this chat, past its composer, and keeps them when the send fails', async () => {
      const r = quoteRoot();
      hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
      await render();
      await type('my own draft', mainInput());
      await act(async () => { quote!('Phase 2: 50% once error rates hold'); });
      expect(quoteCards()).toHaveLength(1);
      mocks.send.mockRejectedValueOnce(new Error('offline'));
      await type('Make it five days.');
      await act(async () => { sendButton()!.click(); });
      await flush();
      expect(mocks.pcSend).not.toHaveBeenCalled();
      expect(alert()?.textContent).toMatch(/^Couldn't send to .+\. Try again\.$/);
      expect(quoteCards()).toHaveLength(1);
      expect(input().value).toBe('Make it five days.');
      await act(async () => { sendButton()!.click(); });
      await flush();
      expect(mocks.send).toHaveBeenCalledTimes(2);
      expect(mocks.send.mock.calls[1].slice(0, 3)).toEqual(['p1', 'main', '> Phase 2: 50% once error rates hold\n\nMake it five days.']);
      expect(mocks.send.mock.calls[1][6]).toEqual(expect.any(String));
      expect(panel()).toBeNull();
      expect(mainInput().value).toBe('my own draft');
      act(() => r.unmount());
    });

    it('keeps a quote taken while a send is on its way for the next message (Devin, Bugbot, #2811)', async () => {
      const r = quoteRoot();
      hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
      await render();
      await act(async () => { quote!('Phase 1: 5% of EU traffic'); });
      let went: (v: unknown) => void = () => {};
      mocks.send.mockImplementationOnce(() => new Promise(res => { went = res; }));
      await act(async () => { sendButton()!.click(); });
      await flush();
      await act(async () => { quote!('Phase 2: 50% once error rates hold'); });
      await act(async () => { went({ queued: false, turnId: 't1' }); });
      await flush();
      expect(mocks.send.mock.calls[0][2]).toBe('> Phase 1: 5% of EU traffic');
      expect(quoteCards().map(c => c.querySelector('.chat-quote-text')!.textContent)).toEqual(['Phase 2: 50% once error rates hold']);
      act(() => r.unmount());
    });

    it('keeps the quotes and their replies in the draft until the chat takes the message, through a reload (Devin, #2811)', async () => {
      const r = quoteRoot();
      hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
      await render();
      await act(async () => { quote!('Phase 1: 5% of EU traffic'); });
      await type('Who owns this?', replyBox());
      await pick('t1');
      // The comments request is still on its way when the page reloads.
      mocks.pcSend.mockImplementationOnce(() => new Promise(() => {}));
      await act(async () => { sendButton()!.click(); });
      await flush();
      expect(mocks.send).not.toHaveBeenCalled();
      act(() => root.unmount());
      container.remove();
      resetPanelDrafts();
      await render();
      expect(quoteCards()).toHaveLength(1);
      expect(replyBox().value).toBe('Who owns this?');
      act(() => r.unmount());
    });

    it('keeps a reply edited in another tab while the send was on its way, and no × while it is (Devin, Bugbot, #2811)', async () => {
      const r = quoteRoot();
      hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
      await render();
      await act(async () => { quote!('Phase 1: 5% of EU traffic'); });
      await type('Who owns this?', replyBox());
      let went: (v: unknown) => void = () => {};
      mocks.send.mockImplementationOnce(() => new Promise(res => { went = res; }));
      await act(async () => { sendButton()!.click(); });
      await flush();
      expect(document.querySelector<HTMLButtonElement>('.chat-panel-composer button[aria-label="Remove quote 1"]')!.disabled).toBe(true);
      // Another tab edits the reply meanwhile.
      const key = Object.keys(localStorage).find(k => k.startsWith('termag.chat.quotes.panel'))!;
      const stored = JSON.parse(localStorage.getItem(key)!) as Array<{ reply: string }>;
      localStorage.setItem(key, JSON.stringify(stored.map(q => ({ ...q, reply: 'Who owns this, and when?' }))));
      await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key })); });
      await act(async () => { went({ queued: false, turnId: 't1' }); });
      await flush();
      expect(mocks.send.mock.calls[0][2]).toBe('> Phase 1: 5% of EU traffic\n\nWho owns this?');
      expect(quoteCards()).toHaveLength(1);
      expect(replyBox().value).toBe('Who owns this, and when?');
      act(() => r.unmount());
    });

    it('keeps the quotes, their replies and what is typed when this chat never starts on them (Devin, #2811)', async () => {
      const r = quoteRoot();
      hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
      await render();
      await act(async () => { quote!('Phase 1: 5% of EU traffic'); });
      await type('Say who flips it.', replyBox());
      await type('And soon.');
      mocks.send.mockResolvedValueOnce({ queued: false, notStarted: true });
      await act(async () => { sendButton()!.click(); });
      await flush();
      expect(mocks.send).toHaveBeenCalledTimes(1);
      expect(quoteCards()).toHaveLength(1);
      expect(replyBox().value).toBe('Say who flips it.');
      expect(input().value).toBe('And soon.');
      expect(alert()?.textContent).toMatch(/^Couldn't send to .+\. Try again\.$/);
      // Nor does the conversation show it as sent.
      expect(document.querySelector('.chat-conv')?.textContent ?? '').not.toContain('Phase 1: 5% of EU traffic');
      act(() => r.unmount());
    });

    it('lets go of quotes another tab sent or forgot (Bugbot, #2811)', async () => {
      const r = quoteRoot();
      hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
      await render();
      await act(async () => { quote!('Phase 1: 5% of EU traffic'); });
      const key = Object.keys(localStorage).find(k => k.startsWith('termag.chat.quotes.panel'))!;
      expect(key).toBeTruthy();
      localStorage.removeItem(key);
      await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key })); });
      expect(quoteCards()).toHaveLength(0);
      act(() => r.unmount());
    });

    it('gives the same words quoted twice a card each (Bugbot, #2811)', async () => {
      const r = quoteRoot();
      hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
      await render();
      await act(async () => { quote!('Owner: Hal Brook'); });
      await act(async () => { quote!('Owner: Hal Brook'); });
      expect(quoteCards()).toHaveLength(2);
      act(() => r.unmount());
    });

    it('shows a quote\'s words whole, as they will go, and no control that jumps to the conversation (Bugbot, Cursor security, #2811)', async () => {
      const r = quoteRoot();
      hide = showBesideChat('p1', 'main', { space: 'docs', path: 'plans/plan.md' });
      await render();
      const long = `${'Phase 1: 5% of EU traffic, '.repeat(12)}then hold.`;
      await act(async () => { quote!(long); });
      const line = quoteCards()[0].querySelector('.chat-quote-text')!;
      expect(line.tagName).toBe('SPAN');
      expect(line.textContent).toBe(long);
      expect(line.getAttribute('title')).toBeNull();
      act(() => r.unmount());
    });
  });
});
