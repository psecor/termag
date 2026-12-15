// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLAIM_TTL_MS, claimQueued, queueKey, readQueued, releaseQueued, writeQueued } from './newChat';
import { handOffQueued, useQueuedMessage, type QueuedMessage } from './useQueuedMessage';

const latest: { current: QueuedMessage | null } = { current: null };
let renders = 0;
// The send id each send carried, in order (chat/newChat.ts queuedSendId).
let sendIds: Array<string | undefined> = [];

function Harness(props: { projectId: string; workstream?: string; up?: boolean; raw?: boolean; send: (p: string, w: string, k: string) => Promise<void> }) {
  renders++;
  const { send } = props;
  const recorded = React.useCallback((p: string, w: string, k: string, id?: string) => { sendIds.push(id); return send(p, w, k); }, [send]);
  latest.current = useQueuedMessage({ projectId: props.projectId, workstream: props.workstream ?? 'main', up: props.up ?? true, offline: false, send: recorded, raw: props.raw });
  return null;
}

function deferred() {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  sendIds = [];
  root = createRoot(document.createElement('div'));
});

afterEach(() => { act(() => root.unmount()); });

const flush = () => act(async () => { await Promise.resolve(); });

describe('useQueuedMessage', () => {
  it("sends a worktree's first message to its project and workstream, from that workstream's own queue", async () => {
    writeQueued(localStorage, queueKey('A', 'fix-login'), 'fix the login');
    writeQueued(localStorage, 'A', 'for main');
    const send = vi.fn(() => Promise.resolve());
    await act(async () => root.render(<Harness projectId="A" workstream="fix-login" send={send} />));
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('A', 'fix-login', 'fix the login');
    expect(readQueued(localStorage, queueKey('A', 'fix-login'))).toBeNull();
    expect(readQueued(localStorage, 'A')).toBe('for main');
  });

  it('sends the queued message once Claude is up and clears it after the send', async () => {
    writeQueued(localStorage, 'A', 'fix the bug');
    const send = vi.fn(() => Promise.resolve());
    await act(async () => root.render(<Harness projectId="A" up={false} send={send} />));
    expect(latest.current?.queued).toBe('fix the bug');
    expect(send).not.toHaveBeenCalled();

    await act(async () => root.render(<Harness projectId="A" up send={send} />));
    await flush();
    expect(send).toHaveBeenCalledWith('A', 'main', 'fix the bug');
    expect(latest.current?.queued).toBeNull();
    expect(latest.current?.echo).toBe('fix the bug');
    expect(readQueued(localStorage, 'A')).toBeNull();
  });

  it('flattens newlines for a pane, and keeps them for the chat runner', async () => {
    writeQueued(localStorage, 'A', 'first line\nsecond line');
    const send = vi.fn(() => Promise.resolve());
    await act(async () => root.render(<Harness projectId="A" send={send} />));
    await flush();
    expect(send).toHaveBeenCalledWith('A', 'main', 'first line second line');

    writeQueued(localStorage, 'B', 'first line\nsecond line\n');
    await act(async () => root.render(<Harness projectId="B" raw send={send} />));
    await flush();
    expect(send).toHaveBeenLastCalledWith('B', 'main', 'first line\nsecond line');
  });

  it('settles a send that lands after a switch on its own chat, not the open one', async () => {
    writeQueued(localStorage, 'A', 'message for A');
    writeQueued(localStorage, 'B', 'message for B');
    const sendA = deferred();
    const send = vi.fn((p: string) => (p === 'A' ? sendA.promise : new Promise<void>(() => {})));

    await act(async () => root.render(<Harness projectId="A" send={send} />));
    expect(send).toHaveBeenCalledWith('A', 'main', 'message for A');

    await act(async () => root.render(<Harness projectId="B" up={false} send={send} />));
    expect(latest.current?.queued).toBe('message for B');

    await act(async () => { sendA.resolve(); await sendA.promise; });
    await flush();
    expect(latest.current?.queued).toBe('message for B');
    expect(latest.current?.echo).toBeNull();
    expect(readQueued(localStorage, 'A')).toBeNull();
    expect(readQueued(localStorage, 'B')).toBe('message for B');
  });

  it('keeps the message after a failed send and sends it again only on retry', async () => {
    writeQueued(localStorage, 'A', 'fix the bug');
    const send = vi.fn<(p: string, w: string, k: string) => Promise<void>>(
      () => Promise.reject({ response: { status: 503, data: { error: "Owner's agent is offline" } } }),
    );
    await act(async () => root.render(<Harness projectId="A" send={send} />));
    await flush();
    expect(latest.current?.error).toBe("Owner's agent is offline");
    expect(latest.current?.queued).toBe('fix the bug');
    expect(readQueued(localStorage, 'A')).toBe('fix the bug');
    expect(send).toHaveBeenCalledTimes(1);

    await act(async () => root.render(<Harness projectId="A" send={send} />));
    expect(send).toHaveBeenCalledTimes(1);

    send.mockImplementation(() => Promise.resolve());
    await act(async () => { latest.current!.retry(); });
    await flush();
    expect(send).toHaveBeenCalledTimes(2);
    expect(readQueued(localStorage, 'A')).toBeNull();
  });

  it("a new session's first message is sent exactly once: a send whose answer was lost and its Retry carry one send id, the next message another", async () => {
    writeQueued(localStorage, 'A', 'connect the MCP server');
    // The orchestrator stops waiting while the box goes on to start the turn (backend services/chatRunner.ts chatSendTimeoutMs).
    const send = vi.fn<(p: string, w: string, k: string) => Promise<void>>(
      () => Promise.reject({ response: { status: 502, data: { error: 'Agent request timed out: chat-send' } } }),
    );
    await act(async () => root.render(<Harness projectId="A" raw send={send} />));
    await flush();
    expect(latest.current?.error).toBe('Agent request timed out: chat-send');

    send.mockImplementation(() => Promise.resolve());
    await act(async () => { latest.current!.retry(); });
    await flush();
    expect(send).toHaveBeenCalledTimes(2);
    expect(sendIds).toHaveLength(2);
    expect(sendIds[0]).toMatch(/^[A-Za-z0-9-]{8,64}$/);
    // The box answers a repeat of the id as it answered the first send, and starts no second turn (agent/chat-send-ids.js).
    expect(sendIds[1]).toBe(sendIds[0]);

    act(() => { latest.current!.enqueue('and then the next one'); });
    await flush();
    expect(send).toHaveBeenCalledTimes(3);
    expect(sendIds[2]).toMatch(/^[A-Za-z0-9-]{8,64}$/);
    expect(sendIds[2]).not.toBe(sendIds[0]);
  });

  it('leaves a message another tab is sending alone', async () => {
    writeQueued(localStorage, 'A', 'fix the bug');
    claimQueued(localStorage, 'A', 'other-tab', Date.now());
    const send = vi.fn(() => Promise.resolve());
    await act(async () => root.render(<Harness projectId="A" send={send} />));
    await flush();
    expect(send).not.toHaveBeenCalled();
    expect(latest.current?.queued).toBe('fix the bug');
  });

  it('queues what is typed before Claude is up after what is already waiting', async () => {
    writeQueued(localStorage, 'A', 'first');
    await act(async () => root.render(<Harness projectId="A" up={false} send={() => Promise.resolve()} />));
    await act(async () => { latest.current!.enqueue('second'); });
    expect(latest.current?.queued).toBe('first second');
    expect(readQueued(localStorage, 'A')).toBe('first second');
  });

  it('never sends a chat twice while its send is in flight, even after another chat sent in between', async () => {
    writeQueued(localStorage, 'A', 'message for A');
    writeQueued(localStorage, 'B', 'message for B');
    const pending = new Map<string, ReturnType<typeof deferred>>();
    const send = vi.fn((p: string) => { const d = deferred(); pending.set(p, d); return d.promise; });

    await act(async () => root.render(<Harness projectId="A" send={send} />));
    await act(async () => root.render(<Harness projectId="B" send={send} />));
    await act(async () => root.render(<Harness projectId="A" send={send} />));
    expect(send.mock.calls.map(c => c[0])).toEqual(['A', 'B']);

    await act(async () => { pending.get('A')!.resolve(); await pending.get('A')!.promise; });
    await flush();
    expect(latest.current?.queued).toBeNull();
    expect(send.mock.calls.map(c => c[0])).toEqual(['A', 'B']);
    await act(async () => { pending.get('B')!.resolve(); await pending.get('B')!.promise; });
  });

  it('takes over when the tab holding the claim gives it back', async () => {
    writeQueued(localStorage, 'A', 'fix the bug');
    claimQueued(localStorage, 'A', 'other-tab', Date.now());
    const send = vi.fn(() => Promise.resolve());
    await act(async () => root.render(<Harness projectId="A" send={send} />));
    expect(send).not.toHaveBeenCalled();

    releaseQueued(localStorage, 'A', 'other-tab');
    await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: 'termag-chat-queued-claim:A' })); });
    await flush();
    expect(send).toHaveBeenCalledWith('A', 'main', 'fix the bug');
  });

  it('keeps its claim for as long as its send is in flight, so another tab never sends the message again meanwhile', async () => {
    vi.useFakeTimers();
    try {
      writeQueued(localStorage, 'A', 'fix the bug');
      // The orchestrator may wait CHAT_SEND_TIMEOUT_MS (60 s) for the box, after a claim update's hold of up to 150 s.
      const inFlight = deferred();
      const send = vi.fn(() => inFlight.promise);
      await act(async () => root.render(<Harness projectId="A" send={send} />));
      expect(send).toHaveBeenCalledTimes(1);
      for (let waited = 0; waited < 4 * CLAIM_TTL_MS; waited += 5_000) {
        await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
        expect(claimQueued(localStorage, 'A', 'other-tab', Date.now()), `another tab took the claim ${waited + 5_000} ms into the send`).toBeNull();
      }
      await act(async () => { inFlight.resolve(); await inFlight.promise; });
      expect(readQueued(localStorage, 'A')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops renewing once its send settles: a failed send gives the claim back for Retry or another tab', async () => {
    vi.useFakeTimers();
    try {
      writeQueued(localStorage, 'A', 'fix the bug');
      const inFlight = deferred();
      const send = vi.fn(() => inFlight.promise);
      await act(async () => root.render(<Harness projectId="A" send={send} />));
      await act(async () => { inFlight.reject({ response: { status: 502, data: { error: 'Agent request timed out: chat-send' } } }); await inFlight.promise.catch(() => {}); });
      await act(async () => { await vi.advanceTimersByTimeAsync(CLAIM_TTL_MS); });
      expect(claimQueued(localStorage, 'A', 'other-tab', Date.now())).toBe('fix the bug');
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes over once a claim left by a tab that went away has expired', async () => {
    vi.useFakeTimers();
    try {
      writeQueued(localStorage, 'A', 'fix the bug');
      claimQueued(localStorage, 'A', 'other-tab', Date.now());
      const send = vi.fn(() => Promise.resolve());
      await act(async () => root.render(<Harness projectId="A" send={send} />));
      await act(async () => { await vi.advanceTimersByTimeAsync(CLAIM_TTL_MS - 1_000); });
      expect(send).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(send).toHaveBeenCalledWith('A', 'main', 'fix the bug');
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops a message storage no longer holds, without retrying', async () => {
    vi.useFakeTimers();
    try {
      writeQueued(localStorage, 'C', 'fix the bug');
      const send = vi.fn(() => Promise.resolve());
      await act(async () => root.render(<Harness projectId="C" up={false} send={send} />));
      expect(latest.current?.queued).toBe('fix the bug');
      localStorage.removeItem('termag-chat-queued:C');
      await act(async () => root.render(<Harness projectId="C" up send={send} />));
      expect(send).not.toHaveBeenCalled();
      expect(latest.current?.queued).toBeNull();
      const before = renders;
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(renders).toBe(before);
      expect(send).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('says so, instead of looping, when no claim can be written', async () => {
    vi.useFakeTimers();
    writeQueued(localStorage, 'D', 'fix the bug');
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
    try {
      const send = vi.fn(() => Promise.resolve());
      await act(async () => root.render(<Harness projectId="D" send={send} />));
      expect(send).not.toHaveBeenCalled();
      expect(latest.current?.error).toMatch(/could not reserve/);
      expect(latest.current?.queued).toBe('fix the bug');
      const before = renders;
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(renders).toBe(before);
      expect(send).not.toHaveBeenCalled();
    } finally {
      setItem.mockRestore();
      vi.useRealTimers();
    }
  });

  it('reports a message storage would not hold', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
    try {
      await act(async () => root.render(<Harness projectId="E" up={false} send={() => Promise.resolve()} />));
      let held = true;
      await act(async () => { held = latest.current!.enqueue('fix the bug'); });
      expect(held).toBe(false);
      expect(latest.current?.queued).toBeNull();
    } finally {
      setItem.mockRestore();
    }
  });

  it('does not resend after the chat view remounts while its send is in flight', async () => {
    writeQueued(localStorage, 'F', 'fix the bug');
    const d = deferred();
    const send = vi.fn(() => d.promise);
    await act(async () => root.render(<Harness projectId="F" send={send} />));
    act(() => root.unmount());
    root = createRoot(document.createElement('div'));
    await act(async () => root.render(<Harness projectId="F" send={send} />));
    expect(send).toHaveBeenCalledTimes(1);
    expect(latest.current?.queued).toBe('fix the bug');

    await act(async () => { d.resolve(); await d.promise; });
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(latest.current?.queued).toBeNull();
  });

  it('sends what was queued behind a message once that one is through', async () => {
    writeQueued(localStorage, 'G', 'first');
    const d = deferred();
    const send = vi.fn((_p: string, _w: string, k: string) => (k === 'first' ? d.promise : Promise.resolve()));
    await act(async () => root.render(<Harness projectId="G" send={send} />));
    writeQueued(localStorage, 'G', 'first second');
    await act(async () => { d.resolve(); await d.promise; });
    await flush();
    await flush();
    expect(send.mock.calls.map(c => c[2])).toEqual(['first', 'second']);
    expect(readQueued(localStorage, 'G')).toBeNull();
  });
});

// : New session hands its first message to the orchestrator at once (handOffQueued), so leaving the
// page while the box provisions loses nothing; the session's own view, mounted meanwhile, never sends it a second time.
describe('handOffQueued', () => {
  it('sends the queued message once, with its send id, and the view mounted meanwhile shows it queued, then echoes it', async () => {
    writeQueued(localStorage, 'A', 'fix the flaky test');
    const pending = deferred();
    const handed = vi.fn((_p: string, _w: string, _k: string, _id?: string) => pending.promise);
    handOffQueued({ key: 'A', projectId: 'A', workstream: 'main', send: handed, raw: true });
    expect(handed).toHaveBeenCalledTimes(1);
    expect(handed.mock.calls[0].slice(0, 3)).toEqual(['A', 'main', 'fix the flaky test']);
    const id = handed.mock.calls[0][3];
    expect(id).toMatch(/^[A-Za-z0-9-]{8,64}$/);
    // The session's view opens while the send is in flight, with Claude "up": it shows the message and sends nothing.
    const viewSend = vi.fn(() => Promise.resolve());
    await act(async () => root.render(<Harness projectId="A" send={viewSend} />));
    await flush();
    expect(viewSend).not.toHaveBeenCalled();
    expect(latest.current?.queued).toBe('fix the flaky test');
    // The orchestrator took it (held, or sent): the queue lets it go and the view echoes it.
    await act(async () => { pending.resolve(); await pending.promise; });
    await flush();
    expect(readQueued(localStorage, 'A')).toBeNull();
    expect(latest.current?.queued).toBeNull();
    expect(latest.current?.echo).toBe('fix the flaky test');
    expect(viewSend).not.toHaveBeenCalled();
  });

  it('keeps going after the page that started it is gone: nothing is left queued, and nothing sends it again', async () => {
    writeQueued(localStorage, 'A', 'fix the flaky test');
    const pending = deferred();
    const handed = vi.fn(() => pending.promise);
    // New session hands it off and moves on; no view of the session is ever mounted in this tab.
    handOffQueued({ key: 'A', projectId: 'A', workstream: 'main', send: handed, raw: true });
    await act(async () => { pending.resolve(); await pending.promise; });
    await flush();
    expect(handed).toHaveBeenCalledTimes(1);
    expect(readQueued(localStorage, 'A')).toBeNull();
    // Opening the session later sends nothing: the orchestrator has it.
    const viewSend = vi.fn(() => Promise.resolve());
    await act(async () => root.render(<Harness projectId="A" send={viewSend} />));
    await flush();
    expect(viewSend).not.toHaveBeenCalled();
  });

  // Devin on #1976: a refusal that let go of the attachments waits for Retry in the view, as the view's own would.
  it("a hand-off's refusal shows in the view with Retry, and nothing goes until Retry", async () => {
    writeQueued(localStorage, 'A', 'summarize this');
    const refusal = { response: { data: { error: 'This box takes no PDFs. Retry sends the text without the PDF.' } }, queueRefusal: true };
    handOffQueued({ key: 'A', projectId: 'A', workstream: 'main', send: () => Promise.reject(refusal), raw: true });
    await flush();
    await flush();
    const viewSend = vi.fn(() => Promise.resolve());
    await act(async () => root.render(<Harness projectId="A" send={viewSend} />));
    await flush();
    expect(latest.current?.error).toContain('This box takes no PDFs');
    expect(viewSend).not.toHaveBeenCalled();
    await act(async () => { latest.current!.retry(); });
    await flush();
    expect(viewSend).toHaveBeenCalledTimes(1);
    expect(readQueued(localStorage, 'A')).toBeNull();
  });

  it('a view mounted while the hand-off runs shows its refusal when it settles', async () => {
    writeQueued(localStorage, 'A', 'summarize this');
    const pending = deferred();
    handOffQueued({ key: 'A', projectId: 'A', workstream: 'main', send: () => pending.promise, raw: true });
    const viewSend = vi.fn(() => Promise.resolve());
    await act(async () => root.render(<Harness projectId="A" send={viewSend} />));
    await act(async () => { pending.reject({ response: { data: { error: 'Refused: retry without it' } }, queueRefusal: true }); await pending.promise.catch(() => {}); });
    await flush();
    expect(latest.current?.error).toContain('Refused: retry without it');
    expect(viewSend).not.toHaveBeenCalled();
  });

  it('echoes what the hand-off says went: no text for a first message of attachments alone', async () => {
    writeQueued(localStorage, 'A', '[termag:attachments-only] typed literally');
    const viewSend = vi.fn(() => Promise.resolve());
    const pending = deferred();
    handOffQueued({ key: 'A', projectId: 'A', workstream: 'main', send: () => pending.promise.then(() => ({ shown: '' })), raw: true });
    await act(async () => root.render(<Harness projectId="A" send={viewSend} />));
    await act(async () => { pending.resolve(); await pending.promise; });
    await flush();
    expect(latest.current?.echo).toBe('');
  });

  // Bugbot on #1976: the view's own send says what went too, so its echo never shows the attachments-only stand-in.
  it("echoes what the view's own send says went", async () => {
    writeQueued(localStorage, 'A', '[termag:attachments-only]');
    const send = vi.fn(() => Promise.resolve({ shown: '' }));
    await act(async () => root.render(<Harness projectId="A" send={send as never} />));
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(latest.current?.echo).toBe('');
  });

  it('a failed hand-off leaves it queued for the view, which sends it with the same send id', async () => {
    writeQueued(localStorage, 'A', 'fix the flaky test');
    const handed = vi.fn((_p: string, _w: string, _k: string, _id?: string) => Promise.reject(new Error('network')));
    handOffQueued({ key: 'A', projectId: 'A', workstream: 'main', send: handed, raw: true });
    await flush();
    await flush();
    expect(readQueued(localStorage, 'A')).toBe('fix the flaky test');
    const viewSend = vi.fn(() => Promise.resolve());
    await act(async () => root.render(<Harness projectId="A" send={viewSend} />));
    await flush();
    expect(viewSend).toHaveBeenCalledTimes(1);
    expect(sendIds).toEqual([handed.mock.calls[0][3]]);
  });
});
