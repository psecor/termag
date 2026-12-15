// @vitest-environment jsdom
// Writing to an ask from its tab: the message goes to the ask's own chat, queued behind a turn.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const send = vi.hoisted(() => vi.fn());
vi.mock('../../services/api', () => ({ chatApi: { send } }));

import { AskComposer, askDraftKey, askSends, composerKey } from './AskComposer';

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  send.mockReset();
  localStorage.clear();
  // The tab's queued messages and last error outlive a composer: none left from the test before.
  askSends.start(askDraftKey(chat));
  askSends.finish(askDraftKey(chat), null, false);
  askSends.settle(askDraftKey(chat), 0, Infinity);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const chat = { projectId: 'p2', workstream: 'ask-t1' };
function show(busy = false, onSent = vi.fn()) {
  act(() => root.render(<AskComposer chat={chat} agent="codex" busy={busy} onSent={onSent} />));
  return onSent;
}
function type(text: string) {
  const box = host.querySelector('textarea')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const sendButton = () => [...host.querySelectorAll('button')].find(b => b.textContent?.startsWith('Send'))!;

describe('AskComposer', () => {
  it("sends to the ask's own chat, says the asker isn't told, and clears", async () => {
    send.mockResolvedValue({ queued: false });
    const onSent = show();
    expect(host.textContent).toContain('Goes to the ask’s own session. Codex isn’t told.');
    type('  try the other branch  ');
    await act(async () => { sendButton().click(); });
    expect(send).toHaveBeenCalledWith('p2', 'ask-t1', 'try the other branch', [], null, null, expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), {});
    expect(onSent).toHaveBeenCalled();
    expect(host.querySelector('textarea')!.value).toBe('');
  });

  it("writes to a started session in its words, with its own draft apart from an ask tab's", () => {
    const spawned = { projectId: 'p2', workstream: 'audit-the-reads' };
    act(() => root.render(<AskComposer key="s" chat={spawned} agent="codex" busy={false} to="session" />));
    expect(host.textContent).toContain('Message this session');
    expect(host.textContent).toContain('Goes to that session. Codex isn’t told.');
    expect(host.textContent).not.toContain('ask');
    type('go on');
    expect(composerKey(spawned, 'session')).not.toBe(askDraftKey(spawned));
    // An ask-tab composer on the same chat doesn't hold it; the session's, mounted again, does.
    act(() => root.render(<AskComposer key="a" chat={spawned} agent="codex" busy={false} />));
    expect(host.querySelector('textarea')!.value).toBe('');
    act(() => root.render(<AskComposer key="s2" chat={spawned} agent="codex" busy={false} to="session" />));
    expect(host.querySelector('textarea')!.value).toBe('go on');
  });

  it('shares the draft with another composer on the same ask chat on screen (the Needs-you strip and its tab)', async () => {
    send.mockResolvedValue({ queued: false });
    act(() => root.render(<><AskComposer chat={chat} agent="codex" busy={false} /><AskComposer chat={chat} agent="codex" busy={false} /></>));
    type('try the other branch');
    const [, other] = [...host.querySelectorAll('textarea')];
    expect(other.value).toBe('try the other branch');
    const sendOf = (i: number) => [...host.querySelectorAll('button')].filter(b => b.textContent?.startsWith('Send'))[i];
    await act(async () => { sendOf(1).click(); });
    expect(send).toHaveBeenCalledWith('p2', 'ask-t1', 'try the other branch', [], null, null, expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), {});
  });

  it('queues behind a turn that is running, and says so', async () => {
    send.mockResolvedValue({ queued: true });
    const onSent = show(true);
    type('next');
    await act(async () => { sendButton().click(); });
    expect(send.mock.calls[0][7]).toEqual({ delivery: 'queue' });
    expect(onSent).toHaveBeenCalledWith(true);
    expect(host.textContent).toContain('Queued: it runs once the turn ends.');
    expect(askSends.of(askDraftKey(chat)).held.map(h => h.text)).toEqual(['next']);
  });

  it("stops saying Queued once the ask chat's history says its turn started", async () => {
    send.mockResolvedValue({ queued: true });
    show(true);
    type('next');
    await act(async () => { sendButton().click(); });
    expect(host.textContent).toContain('Queued: it runs once the turn ends.');
    // A read begun before the send was answered can't tell: it keeps it.
    act(() => askSends.settle(askDraftKey(chat), 0, 0));
    expect(host.textContent).toContain('Queued: it runs once the turn ends.');
    act(() => askSends.settle(askDraftKey(chat), 0, Date.now() + 1));
    expect(host.textContent).not.toContain('Queued');
    expect(host.textContent).toContain('Goes to the ask’s own session.');
  });

  it('sends each message with a send id of its own, and keeps it on the held message', async () => {
    send.mockResolvedValue({ queued: true });
    show(true);
    type('one');
    await act(async () => { sendButton().click(); });
    type('two');
    await act(async () => { sendButton().click(); });
    const ids = send.mock.calls.map(c => c[6]);
    expect(new Set(ids).size).toBe(2);
    expect(askSends.of(askDraftKey(chat)).held.map(h => h.sendId)).toEqual(ids);
  });

  it('clears a draft sent from a tab that was shut and opened again while the send was on its way', async () => {
    let answer!: (r: { queued: boolean }) => void;
    send.mockReturnValue(new Promise(res => { answer = res; }));
    show();
    type('Run the tests');
    act(() => { sendButton().click(); });
    act(() => root.unmount());
    root = createRoot(host);
    show();
    // The reopened tab holds the text being sent, and can't send it again meanwhile.
    expect(host.querySelector('textarea')!.value).toBe('Run the tests');
    expect(sendButton().textContent).toBe('Sending…');
    expect(sendButton().disabled).toBe(true);
    await act(async () => { answer({ queued: false }); });
    expect(host.querySelector('textarea')!.value).toBe('');
    expect(sendButton().textContent).toBe('Send');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('says a send failed in a tab that was shut and opened again while it was on its way', async () => {
    let refuse!: (e: Error) => void;
    send.mockReturnValue(new Promise((_, rej) => { refuse = rej; }));
    show();
    type('Run the tests');
    act(() => { sendButton().click(); });
    act(() => root.unmount());
    root = createRoot(host);
    show();
    await act(async () => { refuse(new Error('box is down')); });
    expect(sendButton().textContent).toBe('Send');
    expect(host.textContent).not.toContain('isn’t told');
    expect(host.querySelector('textarea')!.value).toBe('Run the tests');
  });

  it("sends nothing blank, and keeps the text when the send fails", async () => {
    show();
    expect(sendButton().disabled).toBe(true);
    send.mockRejectedValue(new Error('box is down'));
    type('hello');
    await act(async () => { sendButton().click(); });
    expect(host.querySelector('textarea')!.value).toBe('hello');
    expect(host.textContent).not.toContain('isn’t told');
  });

  it('keeps what was typed while the send was on its way', async () => {
    let answer!: (r: { queued: boolean }) => void;
    send.mockReturnValue(new Promise(res => { answer = res; }));
    show();
    type('Run the tests');
    act(() => { sendButton().click(); });
    type('Run the tests on the other branch');
    await act(async () => { answer({ queued: false }); });
    expect(send.mock.calls[0][2]).toBe('Run the tests');
    expect(host.querySelector('textarea')!.value).toBe(' on the other branch');
  });

  it('keeps an unsent draft when the tab is shut and opened again, per ask chat', async () => {
    show();
    type('half a follow-up');
    act(() => root.unmount());
    root = createRoot(host);
    show();
    expect(host.querySelector('textarea')!.value).toBe('half a follow-up');
    act(() => root.render(<AskComposer chat={{ projectId: 'p2', workstream: 'ask-t2' }} agent="codex" busy={false} onSent={vi.fn()} />));
    expect(host.querySelector('textarea')!.value).toBe('');
    // A send drops the draft it sent.
    show();
    send.mockResolvedValue({ queued: true });
    await act(async () => { sendButton().click(); });
    expect(localStorage.getItem(`termag.chat.draft.${askDraftKey(chat)}`)).toBeNull();
  });
});

describe('askSends.settle by send id', () => {
  const key = 'settle-by-id';
  const hold = (text: string, sendId?: string, at = 1000) => askSends.finish(key, { draft: text, text, ...(sendId ? { sendId } : {}) }, true, at);
  beforeEach(() => {
    askSends.settle(key, 0, Infinity);
  });

  it('keeps just the held sends the box still names, whatever else waits on the chat', () => {
    hold('a', 'send-aaaa-0001');
    hold('b', 'send-bbbb-0002');
    // A `termag ask --thread` follow-up waits too (queued 2), but the box has started a.
    askSends.settle(key, 2, 2000, ['send-bbbb-0002']);
    expect(askSends.of(key).held.map(h => h.text)).toEqual(['b']);
    askSends.settle(key, 1, 2000, []);
    expect(askSends.of(key).held).toEqual([]);
  });

  it('settles one held without an id by the count of the jobs the box names none for', () => {
    hold('named', 'send-aaaa-0001');
    hold('plain');
    // Two wait: the named one and one with no id, which is ours.
    askSends.settle(key, 2, 2000, ['send-aaaa-0001']);
    expect(askSends.of(key).held.map(h => h.text)).toEqual(['named', 'plain']);
    // Only the named one waits: the plain one started.
    askSends.settle(key, 1, 2000, ['send-aaaa-0001']);
    expect(askSends.of(key).held.map(h => h.text)).toEqual(['named']);
  });

  it('goes by the count from an older agent, and leaves a send newer than the read', () => {
    hold('a', 'send-aaaa-0001');
    hold('late', 'send-cccc-0003', 3000);
    askSends.settle(key, 0, 2000);
    expect(askSends.of(key).held.map(h => h.text)).toEqual(['late']);
  });
});
