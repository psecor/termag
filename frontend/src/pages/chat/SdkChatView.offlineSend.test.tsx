// @vitest-environment jsdom
// A send to a chat whose box's agent is offline: the message joins this
// browser's queue instead of bouncing back into the composer, and goes once
// the chat is up again (pages/chat/useSdkChat.ts deliver, chat/navigateAwayGuard.ts).
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Instance, Project } from '../../types';
import { queueKey, readQueued } from '../../chat/newChat';
import { forgetSnapshots } from '../../chat/chatSnapshot';

const mocks = vi.hoisted(() => ({
  history: vi.fn(),
  send: vi.fn(),
  start: vi.fn(),
  reload: vi.fn(async () => {}),
  boxes: [] as unknown[],
  listeners: new Set<() => void>(),
  flags: {} as Record<string, unknown>,
  mode: undefined as 'steer' | 'queue' | undefined,
}));

vi.mock('../../contexts/AuthContext', async importOriginal => ({
  ...(await importOriginal<typeof import('../../contexts/AuthContext')>()),
  useAuth: () => ({ user: { chatSendMode: mocks.mode } }),
}));

vi.mock('../../flags', async importOriginal => {
  const actual = await importOriginal<typeof import('../../flags')>();
  return { ...actual, useFlag: <T,>(key: string, fallback: T) => (key in mocks.flags ? mocks.flags[key] as T : fallback) };
});

vi.mock('../../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  chatApi: { history: mocks.history, send: mocks.send, reclaim: vi.fn(), interrupt: vi.fn(), openInTerminal: vi.fn(), trust: vi.fn() },
  instancesApi: { start: mocks.start },
  activityApi: { heartbeat: () => Promise.resolve() },
  visitsApi: { record: () => Promise.resolve() },
}));
vi.mock('../../contexts/ProjectContext', async importOriginal => ({
  ...(await importOriginal<typeof import('../../contexts/ProjectContext')>()),
  useProjects: () => ({ settleProjectClone: vi.fn(), reloadProjects: vi.fn(async () => {}) }),
}));
vi.mock('../../services/boxFeed', () => ({
  boxFeed: {
    subscribe: (l: () => void) => { mocks.listeners.add(l); return () => { mocks.listeners.delete(l); }; },
    getSnapshot: () => mocks.boxes,
    hasLoaded: () => true,
    isGone: () => false,
    lookFor: () => {},
    reload: mocks.reload,
    upsert: (b: Instance) => { mocks.boxes = (mocks.boxes as Instance[]).map(x => (x.id === b.id ? b : x)); mocks.listeners.forEach(l => l()); },
  },
}));
vi.mock('../../chat/chatEvents', () => ({
  chatEvents: { subscribe: () => () => {}, subscribeReconnect: () => () => {} },
}));
vi.mock('../../chat/ClaudeLoginCard', () => ({ ClaudeLoginCard: () => null }));

import { SdkChatView } from './SdkChatView';

const project = {
  id: 'p1', name: 'web', instanceId: 'b1', repoUrl: null, setupStatus: 'ready', setupError: null, role: 'owner', workflows: [], workstreams: [],
} as unknown as Project;

const entries = [
  { type: 'user', message: { role: 'user', content: 'what is in the readme?' } },
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'It explains how to run the stack.' }] } },
];
const liveHistory = {
  chatKey: 'p1--main', workstream: 'main', sessionId: 's1', running: false, queued: 0, liveInput: false, parked: false, turn: null,
  checkoutReady: true, sendsLive: false, imageInput: false, stopsTurn: false,
  entries, turns: [], model: 'sonnet', trust: { trusted: true, reason: 'trusted', mode: 'bypassPermissions' }, canTrust: true,
};
const offline = { response: { status: 503, data: { error: "The box's agent is offline", code: 'offline' } } };

const box = (status: Instance['status']) => ({ id: 'b1', name: 'cp-tools-10261', kind: 'ec2', ec2InstanceId: 'i-b1', status }) as Instance;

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

const transcript = () => container.textContent ?? '';
const composerValue = () => (container.querySelector('textarea') as HTMLTextAreaElement | null)?.value ?? '';
const composerError = () => container.querySelector('.chat-composer-note[data-error]')?.textContent ?? null;
// The queue's own send is the one that asks to wait for the chat (chat/firstSend.ts).
const holdUntilReadyCalls = () => mocks.send.mock.calls.filter(c => (c[7] as { holdUntilReady?: boolean } | undefined)?.holdUntilReady === true);

async function send(text = 'and the tests?') {
  const input = container.querySelector('textarea') as HTMLTextAreaElement;
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    set.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const form = container.querySelector('form.chat-composer') as HTMLFormElement;
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  await flush();
}

beforeEach(() => {
  forgetSnapshots();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  sessionStorage.clear();
  mocks.history.mockReset();
  mocks.send.mockReset().mockResolvedValue({ queued: false, turnId: 't1' });
  mocks.start.mockReset().mockResolvedValue({ ok: true, status: 'starting' });
  mocks.reload.mockReset().mockResolvedValue(undefined);
  mocks.boxes = [box('ready')];
  mocks.mode = undefined;
  for (const key of Object.keys(mocks.flags)) delete mocks.flags[key];
});

afterEach(() => {
  if (container?.isConnected) {
    act(() => root.unmount());
    container.remove();
  }
  vi.useRealTimers();
});

describe('a send to a chat whose box agent is offline', () => {
  it('queues the message in this browser instead of bouncing it back, and its send asks to wait for the chat', async () => {
    mocks.history.mockResolvedValueOnce(liveHistory)
      .mockResolvedValueOnce({ ...liveHistory, continuation: { held: [{ id: 'h1', text: 'and the tests?', mine: true }] } });
    mocks.send.mockRejectedValueOnce(offline).mockResolvedValueOnce({ held: true, queued: true });
    await render();
    await send();
    // The composer is empty, with the message shown as queued — not given back, and no error note.
    expect(composerValue()).toBe('');
    expect(composerError()).toBeNull();
    // The queue's send asked the orchestrator to hold it (chat/firstSend.ts holdUntilReady).
    expect(holdUntilReadyCalls()).toHaveLength(1);
    expect(holdUntilReadyCalls()[0]![2]).toBe('and the tests?');
    // Held on the orchestrator, it shows in every tab until it goes in.
    expect(transcript()).toContain('sent once the chat is back');
    expect(container.querySelector('[data-held-id="h1"]')).not.toBeNull();
    // Nothing waits in this browser's queue any more: the orchestrator has it.
    expect(readQueued(localStorage, queueKey('p1', 'main'))).toBeNull();
  });

  it('a message queued while the history itself answers offline is asked about again, and goes once the chat is live', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mocks.history.mockRejectedValue(offline);
    await render();
    await send();
    // Nothing is up: the message waits in this browser, shown as queued.
    expect(composerValue()).toBe('');
    expect(composerError()).toBeNull();
    expect(readQueued(localStorage, queueKey('p1', 'main'))).toBe('and the tests?');
    expect(transcript()).toContain('sent as soon as Claude is ready');
    const reads = mocks.history.mock.calls.length;
    await act(async () => { vi.advanceTimersByTime(2500); });
    await flush();
    // The view looks again on its own, without a click.
    expect(mocks.history.mock.calls.length).toBeGreaterThan(reads);
    // The agent is back: the queued message goes, asking to wait for the chat.
    mocks.history.mockResolvedValue(liveHistory);
    await act(async () => { vi.advanceTimersByTime(2500); });
    await flush();
    expect(holdUntilReadyCalls()).toHaveLength(1);
    // The send settles through a few promises (the queue's claim, the echo) before it drops the row.
    await flush();
    await flush();
    expect(readQueued(localStorage, queueKey('p1', 'main'))).toBeNull();
  });

  it("a refusal that says a send is taken (takesSends) queues out at once, offline gate or not", async () => {
    // The 503 carries continuation.takesSends (backend routes/chat.ts withWaiting): the orchestrator
    // can hold the send, so the browser queue hands it over the moment it is enqueued.
    const taken = { response: { status: 503, data: { error: "The box's agent is offline", code: 'offline', continuation: { takesSends: true } } } };
    mocks.history.mockRejectedValue(taken);
    await render();
    await send();
    expect(composerValue()).toBe('');
    expect(holdUntilReadyCalls()).toHaveLength(1);
    await flush();
    await flush();
    expect(readQueued(localStorage, queueKey('p1', 'main'))).toBeNull();
  });

  it("a message that cannot join the one already queued bounces with why, and the queue keeps waiting", async () => {
    // Already queued: a message with a file block. Files go in a message of their own (chat/chatTextFiles.ts).
    localStorage.setItem('termag-chat-queued:p1', 'Attached file: notes.md\n```md\n# Hi\n```');
    mocks.history.mockResolvedValue(liveHistory);
    // The queue's own send of the waiting row fails too (the agent is offline), and it stays queued.
    mocks.send.mockRejectedValue(offline);
    await render();
    await send();
    // Back in the composer with the join refusal, and the queued row untouched.
    expect(composerValue()).toBe('and the tests?');
    expect(composerError()).toContain('files go in a message of their own');
    expect(readQueued(localStorage, queueKey('p1', 'main'))).toBe('Attached file: notes.md\n```md\n# Hi\n```');
  });

  it("a queue-only send behind a running Codex turn bounces, so it cannot come back as live input", async () => {
    mocks.mode = 'queue';
    mocks.history.mockResolvedValue({ ...liveHistory, running: true, liveInput: true, sendsLive: true, model: 'gpt-6.2-astra', backend: 'codex', codexSteer: true });
    mocks.send.mockRejectedValueOnce(offline);
    await render();
    await send('what are the changes in analytics behavior and the new-tab URL, re: telemetry?');
    // The send went as queue-only, and the failure put the text back in the composer: the browser
    // queue's send has no delivery of its own, so queueing there would lose queue-versus-live.
    expect(mocks.send.mock.calls[0]!.at(-1)).toEqual({ delivery: 'queue' });
    expect(composerValue()).toBe('what are the changes in analytics behavior and the new-tab URL, re: telemetry?');
    expect(readQueued(localStorage, queueKey('p1', 'main'))).toBeNull();
  });

  it("a goal goes as its own message: one that cannot start the queue bounces with why", async () => {
    localStorage.setItem('termag-chat-queued:p1', 'Explain the tests');
    mocks.history.mockResolvedValue(liveHistory);
    mocks.send.mockRejectedValue(offline);
    await render();
    await send('/goal keep the build green');
    expect(composerValue()).toBe('/goal keep the build green');
    expect(composerError()).toBe('A goal goes as its own message. Send it once Claude is ready');
    expect(readQueued(localStorage, queueKey('p1', 'main'))).toBe('Explain the tests');
  });

  it("text queued behind a waiting goal bounces with why, so it cannot become the objective", async () => {
    localStorage.setItem('termag-chat-queued:p1', '/goal keep the build green');
    mocks.history.mockResolvedValue(liveHistory);
    mocks.send.mockRejectedValue(offline);
    await render();
    await send('explain the tests');
    expect(composerValue()).toBe('explain the tests');
    expect(composerError()).toBe('A goal is already waiting for Claude, and it goes as its own message. Send this once Claude is ready');
    expect(readQueued(localStorage, queueKey('p1', 'main'))).toBe('/goal keep the build green');
  });

  it("a later refusal without a continuation drops the one before it, so a stale takesSends cannot open the gate", async () => {
    // First refusal: the orchestrator says it takes sends (and holds a row). The queue hands the
    // message over; its send fails offline, and its settled event asks the history again.
    const taken = { response: { status: 503, data: { error: "The box's agent is offline", code: 'offline', continuation: { takesSends: true, held: [{ id: 'h1', text: 'a waiting row', mine: true }] } } } };
    localStorage.setItem('termag-chat-queued:p1', 'and the tests?');
    mocks.history.mockRejectedValueOnce(taken).mockRejectedValue(offline);
    mocks.send.mockRejectedValue(offline);
    await render();
    await flush();
    await flush();
    // The next refusal carries no continuation: "nothing applies now" — the old one is dropped, so
    // the chat no longer looks like one the orchestrator holds for, and the row is not held out as
    // going in. The message keeps its place in the browser's queue, with why.
    expect(transcript()).not.toContain('sent as soon as Claude is ready');
    expect(readQueued(localStorage, queueKey('p1', 'main'))).toBe('and the tests?');
  });

  it("a failure that says nothing about the chat keeps the continuation it had", async () => {
    // The orchestrator's answer said the chat takes sends; the next ask never reached one.
    const taken = { response: { status: 503, data: { error: "The box's agent is offline", code: 'offline', continuation: { takesSends: true, held: [{ id: 'h1', text: 'a waiting row', mine: true }] } } } };
    localStorage.setItem('termag-chat-queued:p1', 'and the tests?');
    mocks.history.mockRejectedValueOnce(taken).mockRejectedValue(new Error('the network went away'));
    mocks.send.mockRejectedValue(offline);
    await render();
    await flush();
    await flush();
    // Not evidence either way: the held row stays until a read answers for itself.
    expect(transcript()).toContain('sent as soon as Claude is ready');
    expect(readQueued(localStorage, queueKey('p1', 'main'))).toBe('and the tests?');
  });

  it("a send that fails for another reason says that, not the join refusal", async () => {
    localStorage.setItem('termag-chat-queued:p1', 'Attached file: notes.md\n```md\n# Hi\n```');
    mocks.history.mockResolvedValue(liveHistory);
    mocks.send.mockRejectedValue({ response: { status: 500, data: { error: 'The orchestrator could not reach the box' } } });
    await render();
    await send();
    // The queued row cannot be joined, but that is not why this send failed: the real error shows,
    // and the text comes back to the composer.
    expect(composerError()).toBe('The orchestrator could not reach the box');
    expect(composerValue()).toBe('and the tests?');
    expect(readQueued(localStorage, queueKey('p1', 'main'))).toBe('Attached file: notes.md\n```md\n# Hi\n```');
  });
});
