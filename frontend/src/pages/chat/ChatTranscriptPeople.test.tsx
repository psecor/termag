// @vitest-environment jsdom
// Multiplayer chat in the transcript and composer (ChatTranscriptPeople.tsx): whom a head names, the box's pill and
// lines while a member's send wakes it or waits on its owner, held messages' notes, who's typing, and the heartbeat.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatPeopleAnswer } from '../../services/api';
import { ChatPeopleContext, useTypingPresence, type ChatPeopleState, type ChatSenders } from '../../chat/useChatPeople';
import { continuationStatus } from '../../chat/continuation';

const s = vi.hoisted(() => ({ presence: vi.fn(), user: { id: 'u2' } as { id: string } | null }));
vi.mock('../../services/api', async () => {
  const actual = await vi.importActual<typeof import('../../services/api')>('../../services/api');
  return { ...actual, chatPeopleApi: { ...actual.chatPeopleApi, presence: s.presence } };
});
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ user: s.user }) }));

import { boxLineShows, ChatBoxLine, ChatOnBox, chatBoxState, heldNote, senderHead, unnamedOthers, userHead, TypingLine } from './ChatTranscriptPeople';

const answer = (over: Partial<ChatPeopleAnswer> = {}): ChatPeopleAnswer => ({
  you: { role: 'member', memberId: 'm1', canApprove: false },
  owner: { id: 'u1', name: 'Jo Avery', here: true, typing: false, boxName: 'termag-12' },
  members: [
    { memberId: 'm1', userId: 'u2', name: 'Sammy Lee', status: 'joined', invitedAt: '2026-12-08T15:00:00Z', joinedAt: '2026-12-08T15:05:00Z', here: true, typing: false },
    { memberId: 'm2', userId: 'u3', name: 'Harsh Patel', status: 'joined', invitedAt: '2026-12-08T15:00:00Z', joinedAt: '2026-12-08T15:05:00Z', here: true, typing: true },
  ],
  shares: [],
  fullAccess: false,
  ...over,
});
const stateOf = (people: ChatPeopleAnswer | null): ChatPeopleState => ({ projectId: 'p1', workstream: 'main', people, gone: false, reload: () => {}, patch: () => {} });

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  s.presence.mockReset().mockResolvedValue(undefined);
  s.user = { id: 'u2' };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});
const draw = (people: ChatPeopleAnswer | null, node: React.ReactNode) =>
  act(() => root.render(<ChatPeopleContext.Provider value={stateOf(people)}>{node}</ChatPeopleContext.Provider>));

describe('senderHead', () => {
  const senders: ChatSenders = { viewerId: 'u2', ownerId: 'u1', names: new Map([['u1', 'Jo Avery'], ['u2', 'Sammy Lee']]) };
  it("names someone in People with People's name, and the viewer as theirs", () => {
    expect(senderHead(senders, 'u1')).toEqual({ userId: 'u1', name: 'Jo Avery', mine: false });
    expect(senderHead(senders, 'u2')?.mine).toBe(true);
  });
  it('names nobody the line claims outside People, unless the orchestrator gave the name', () => {
    expect(senderHead(senders, 'u9')).toBeNull();
    expect(senderHead(senders, 'u9', 'Harsh Patel')?.name).toBe('Harsh Patel');
    expect(senderHead(null, 'u1')).toBeNull();
  });
  it("heads a bubble: a line's sender and the viewer's own pending send, and guesses no name for one without a line", () => {
    expect(userHead(senders, { from: { id: 'u1', name: 'Jo Avery' } })?.name).toBe('Jo Avery');
    expect(userHead(senders, { pending: true })).toEqual({ userId: 'u2', name: 'Sammy Lee', mine: true });
    expect(userHead(senders, {})).toBeNull();
    // The box's queue gave it back: anyone's, so no head until it goes in.
    expect(userHead(senders, { pending: true, fromQueue: true })).toBeNull();
  });
  it("draws a message without a line as someone else's for a member, never as theirs, and as before for the owner", () => {
    expect(unnamedOthers(senders, {})).toBe(true);
    expect(unnamedOthers({ ...senders, viewerId: 'u1' }, {})).toBe(false);
    expect(unnamedOthers(senders, { from: { id: 'u2' } })).toBe(false);
    expect(unnamedOthers(senders, { pending: true })).toBe(false);
    expect(unnamedOthers(null, {})).toBe(false);
  });
});

describe('the box', () => {
  it('is waking while a send starts it, and asleep while it is down', () => {
    expect(chatBoxState({ phase: 'starting', wake: { by: { userId: 'u2', name: 'Sammy Lee' }, at: 'x' } }, null)).toBe('waking');
    expect(chatBoxState(null, 'stopped')).toBe('asleep');
    expect(chatBoxState(null, 'running')).toBeNull();
  });

  it("says whose box it is, with its state, in a chat with others", () => {
    draw(answer(), <ChatOnBox boxName={null} state="asleep" />);
    expect(host.textContent).toBe("JAon Jo's termag-12 · asleep");
    s.user = { id: 'u1' };
    draw(answer(), <ChatOnBox boxName={null} state={null} />);
    expect(host.textContent).toBe('on termag-12');
    draw(answer({ members: [] }), <ChatOnBox boxName={null} state={null} />);
    expect(host.textContent).toBe('');
  });

  it("says a member's send is waking it, and nothing else", () => {
    draw(answer(), <ChatBoxLine continuation={{ phase: 'starting', wake: { by: { userId: 'u2', name: 'Sammy Lee' }, at: 'x' } }} />);
    expect(host.textContent).toContain("Waking Jo's termag-12 for your message · about a minute · Jo gets a note that you woke it");
    draw(answer(), <ChatBoxLine continuation={{ phase: 'starting' }} />);
    expect(host.textContent).toBe('');
  });

  it("goes under the held messages, or under the sender's own pending send", () => {
    expect(boxLineShows([], [{ kind: 'user' }, { kind: 'assistant' }])).toBe(false);
    expect(boxLineShows([{ id: 'h1' }], [])).toBe(true);
    // The sender's own message is its pending bubble, and heldToShow drops the held copy of it.
    expect(boxLineShows([], [{ kind: 'user', pending: true }])).toBe(true);
  });

  it('puts it on the status line', () => {
    expect(continuationStatus({ phase: 'starting', wake: { by: { userId: 'u2', name: 'Sammy Lee' }, at: 'x' } }, 'termag-12'))
      .toEqual({ tone: 'working', text: "Working · waking termag-12… you can keep typing; messages go in once it's up" });
  });

  it("notes a held message by what the box is doing for it", () => {
    const harsh = { userId: 'u3', name: 'Harsh Patel', mine: false };
    expect(heldNote({ phase: 'starting', wake: { by: { userId: 'u2', name: 'Sammy' }, at: 'x' } }, 'termag-12', null, false)).toBe('goes in as soon as termag-12 is up');
    expect(heldNote({}, 'termag-12', harsh, true)).toBe('waiting for you to start termag-12');
    expect(heldNote({}, 'termag-12', { ...harsh, mine: true }, true)).toBeNull();
  });
});

describe('typing', () => {
  it('names who else is typing, never the viewer', () => {
    draw(answer(), <TypingLine />);
    expect(host.textContent).toBe('HPHarsh is typing');
    draw(answer({ members: answer().members.map(m => ({ ...m, typing: m.userId === 'u2' })) }), <TypingLine />);
    expect(host.querySelector('.mpc-typing')?.textContent).toBe('');
  });

  function Composer({ text }: { text: string }) {
    useTypingPresence(stateOf(answer()), text);
    return null;
  }

  const settle = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });

  it('beats every 3 s while there is text, and says false once when it empties', async () => {
    vi.useFakeTimers();
    draw(answer(), <Composer text="" />);
    await settle();
    expect(s.presence).not.toHaveBeenCalled();
    draw(answer(), <Composer text="Can you" />);
    await settle();
    expect(s.presence).toHaveBeenLastCalledWith('p1', 'main', true);
    act(() => { vi.advanceTimersByTime(3_000); });
    await settle();
    expect(s.presence).toHaveBeenCalledTimes(2);
    draw(answer(), <Composer text="Can you rebase" />);
    await settle();
    expect(s.presence).toHaveBeenCalledTimes(2);
    draw(answer(), <Composer text="" />);
    await settle();
    expect(s.presence).toHaveBeenLastCalledWith('p1', 'main', false);
    act(() => { vi.advanceTimersByTime(6_000); });
    await settle();
    expect(s.presence).toHaveBeenCalledTimes(3);
  });

  it('says false when the composer goes away mid-word, as leaving the chat does (Bugbot, #2687)', async () => {
    draw(answer(), <Composer text="Can you" />);
    await settle();
    act(() => root.render(<></>));
    await settle();
    expect(s.presence.mock.calls.map(c => c[2])).toEqual([true, false]);
  });

  it('sends the stop only after a slow heartbeat has finished (Bugbot, #2687)', async () => {
    let finish: () => void = () => {};
    s.presence.mockImplementationOnce(() => new Promise<void>(r => { finish = r; }));
    draw(answer(), <Composer text="Can you" />);
    draw(answer(), <Composer text="" />);
    await settle();
    expect(s.presence.mock.calls.map(c => c[2])).toEqual([true]);
    finish();
    await settle();
    expect(s.presence.mock.calls.map(c => c[2])).toEqual([true, false]);
  });
});
