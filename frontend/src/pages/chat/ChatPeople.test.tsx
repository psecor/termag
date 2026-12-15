// @vitest-environment jsdom
// Multiplayer chat's People and Invite (ChatPeople.tsx): the owner's switches and Remove and Withdraw, a
// member's Leave, and the Invite dialog's Full access confirm.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatPeopleAnswer } from '../../services/api';
import type { ChatPeopleState } from '../../chat/useChatPeople';

const s = vi.hoisted(() => ({
  setSwitches: vi.fn(),
  remove: vi.fn(),
  invite: vi.fn(),
  search: vi.fn(),
  known: vi.fn(),
  summary: vi.fn(),
  fromSummary: vi.fn(),
  navigate: vi.fn(),
}));
vi.mock('react-router-dom', async () => ({ ...await vi.importActual<typeof import('react-router-dom')>('react-router-dom'), useNavigate: () => s.navigate }));
vi.mock('../../services/api', async () => {
  const actual = await vi.importActual<typeof import('../../services/api')>('../../services/api');
  return {
    ...actual,
    chatPeopleApi: { ...actual.chatPeopleApi, setSwitches: s.setSwitches, remove: s.remove, invite: s.invite, summary: s.summary, fromSummary: s.fromSummary },
    usersApi: { ...actual.usersApi, search: s.search, known: s.known },
  };
});

import { InviteDialog, PeoplePanel } from './ChatPeople';

const answer = (over: Partial<ChatPeopleAnswer> = {}): ChatPeopleAnswer => ({
  you: { role: 'owner' },
  owner: { id: 'u1', name: 'Jo Avery', here: true, typing: false, boxName: 'termag-12' },
  members: [
    { memberId: 'm1', userId: 'u2', name: 'Sammy Lee', status: 'joined', canApprove: false, invitedAt: '2026-12-08T15:00:00Z', joinedAt: '2026-12-08T15:05:00Z', here: true, typing: false },
    { memberId: 'm3', userId: 'u4', name: 'Priya Raman', status: 'invited', canApprove: false, invitedAt: '2026-12-08T15:20:00Z', joinedAt: null, here: false, typing: false },
  ],
  shares: [],
  fullAccess: false,
  ...over,
});

function stateOf(people: ChatPeopleAnswer) {
  const reload = vi.fn<() => void>();
  const patch = vi.fn<(f: (a: ChatPeopleAnswer) => ChatPeopleAnswer) => void>();
  const st: ChatPeopleState = { projectId: 'p1', workstream: 'main', people, gone: false, reload, patch };
  return Object.assign(st, { reload, patch });
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  s.setSwitches.mockReset().mockResolvedValue({});
  s.remove.mockReset().mockResolvedValue({ status: 'removed' });
  s.invite.mockReset().mockResolvedValue({ invited: [{}], refused: [] });
  s.search.mockReset().mockResolvedValue([]);
  s.known.mockReset().mockResolvedValue([]);
  s.summary.mockReset().mockResolvedValue({ title: 'Reorder 401 on checkout', summary: '## Goal\nFix the 401', messages: 12, earlierLeftOut: false });
  s.fromSummary.mockReset().mockResolvedValue({ workstream: 'main-2', title: 'Reorder 401 on checkout', invited: [{}], refused: [] });
  s.navigate.mockReset();
  localStorage.clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
});

const buttons = () => [...document.querySelectorAll('button')];
const button = (name: string) => buttons().find(b => b.textContent?.trim() === name) as HTMLButtonElement | undefined;
const press = async (el: Element) => {
  await act(async () => {
    (el as HTMLElement).click();
  });
};

describe('PeoplePanel', () => {
  it("gives the owner each person's switches, Withdraw for an invite, and the box it runs on", async () => {
    await act(async () => { root.render(<MemoryRouter><PeoplePanel state={stateOf(answer())} viewerId="u1" /></MemoryRouter>); });
    expect(host.textContent).toContain('3 people');
    expect(host.textContent).toContain('Owner · you');
    // One Can approve per person, and no Can wake: a member's message always wakes the box (#2706).
    expect(host.querySelectorAll('[role="switch"], input[type="checkbox"]').length).toBe(2);
    expect(host.textContent).not.toContain('Can wake');
    expect(button('Withdraw')).toBeTruthy();
    expect(host.textContent).toContain('Every turn runs on termag-12 as you');
  });

  it('turns Can approve on for one person', async () => {
    const st = stateOf(answer());
    await act(async () => { root.render(<MemoryRouter><PeoplePanel state={st} viewerId="u1" /></MemoryRouter>); });
    const approve = host.querySelector<HTMLInputElement>('input[aria-label="Sammy can approve"]')!;
    await act(async () => { approve.click(); });
    expect(s.setSwitches).toHaveBeenCalledWith('p1', 'm1', { canApprove: true });
    expect(st.patch).toHaveBeenCalled();
    expect(st.reload).toHaveBeenCalled();
  });

  it('withdraws an invite', async () => {
    const st = stateOf(answer());
    await act(async () => { root.render(<MemoryRouter><PeoplePanel state={st} viewerId="u1" /></MemoryRouter>); });
    await press(button('Withdraw')!);
    expect(s.remove).toHaveBeenCalledWith('p1', 'm3');
  });

  it("shows a member no one's switches, and lets them leave", async () => {
    const st = stateOf(answer({
      you: { role: 'member', memberId: 'm1', canApprove: false },
      members: answer().members.map(m => ({ ...m, canApprove: undefined })),
    }));
    await act(async () => { root.render(<MemoryRouter><PeoplePanel state={st} viewerId="u2" /></MemoryRouter>); });
    expect(host.querySelectorAll('input[type="checkbox"]').length).toBe(0);
    expect(button('Withdraw')).toBeUndefined();
    expect(host.textContent).toContain("Every turn runs on Jo's termag-12 as Jo");
    await press(button('Leave')!);
    expect(s.remove).toHaveBeenCalledWith('p1', 'm1');
  });
});

describe('InviteDialog', () => {
  const draw = async (fullAccess: boolean) => {
    const onClose = vi.fn();
    const onInvited = vi.fn();
    await act(async () => {
      root.render(<MemoryRouter><InviteDialog projectId="p1" workstream="main" title="Checkout moonshot" boxName="termag-12" fullAccess={fullAccess} onClose={onClose} onInvited={onInvited} /></MemoryRouter>);
    });
    return { onClose, onInvited };
  };
  const typeAndEnter = async (text: string) => {
    const input = document.querySelector<HTMLInputElement>('.mpc-invite-field input')!;
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      set.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  };

  it('invites a typed address on a chat without Full access', async () => {
    const { onClose, onInvited } = await draw(false);
    expect(document.body.textContent).not.toContain('This chat has Full access');
    // Whatever the access, the people invited run the chat as its owner.
    expect(document.body.textContent).toContain('People you invite run this chat as you: your box, GitHub and model spend.');
    await typeAndEnter('sammy@example.com');
    expect(document.body.textContent).toContain('sammy@example.com');
    await press(button('Invite')!);
    expect(s.invite).toHaveBeenCalledWith('p1', 'main', ['sammy@example.com'], false);
    expect(onInvited).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('holds more than 20 at once, and says why', async () => {
    await draw(false);
    await typeAndEnter(Array.from({ length: 21 }, (_, i) => `p${i}@example.com`).join(', '));
    expect(document.body.textContent).toContain('You can invite up to 20 people at a time. Take 1 off to send these.');
    expect(button('Invite 21 people')?.disabled ?? [...document.querySelectorAll('button')].find(b => b.textContent?.startsWith('Invite '))!.disabled).toBe(true);
  });

  it('keeps Invite off on a Full access chat until the confirm is ticked, and sends the ack', async () => {
    await draw(true);
    expect(document.body.textContent).toContain('This chat has Full access');
    await typeAndEnter('sammy@example.com');
    expect(button('Invite')!.disabled).toBe(true);
    const ack = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(i => i.closest('label')?.textContent?.includes('I understand'))!;
    expect(ack).toBeTruthy();
    await act(async () => { ack.click(); });
    expect(button('Invite')!.disabled).toBe(false);
    await press(button('Invite')!);
    expect(s.invite).toHaveBeenCalledWith('p1', 'main', ['sammy@example.com'], true);
  });

  it('asks only for people multiplayer is on for, recent people included', async () => {
    localStorage.setItem('termag-recent-people', JSON.stringify([
      { email: 'sammy@example.com', displayName: 'Sammy Lee', at: 2 },
      { email: 'off@example.com', displayName: 'Off Person', at: 1 },
    ]));
    await draw(false);
    expect(s.known).toHaveBeenCalledWith(['sammy@example.com', 'off@example.com'], 'chat-invite');
    const input = document.querySelector<HTMLInputElement>('.mpc-invite-field input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'sa');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => setTimeout(r, 200));
    });
    expect(s.search).toHaveBeenCalledWith('sa', 'chat-invite');
  });

  it("says when someone can't use shared chats yet", async () => {
    s.invite.mockResolvedValue({ invited: [], refused: [{ email: 'off@example.com', code: 'not-enabled' }] });
    await draw(false);
    await typeAndEnter('off@example.com');
    await press(button('Invite')!);
    expect(document.body.textContent).toContain("off@example.com can't use shared chats yet, so they couldn't open this one.");
  });

  it('says why someone was refused and keeps them picked', async () => {
    s.invite.mockResolvedValue({ invited: [], refused: [{ email: 'nobody@example.com', code: 'unknown-user' }] });
    const { onClose } = await draw(false);
    await typeAndEnter('nobody@example.com');
    await press(button('Invite')!);
    expect(document.body.textContent).toContain("hasn't signed in to termag yet");
    expect(onClose).not.toHaveBeenCalled();
  });

  it('sends a typed address as typed, and keeps it picked when refused in another casing (Devin, Bugbot, #2705)', async () => {
    s.invite.mockResolvedValue({ invited: [], refused: [{ email: 'nobody@example.com', code: 'unknown-user' }] });
    await draw(false);
    await typeAndEnter('Nobody@Example.com');
    await press(button('Invite')!);
    expect(s.invite).toHaveBeenCalledWith('p1', 'main', ['Nobody@Example.com'], false);
    // Still picked, so a second Invite sends it again rather than nothing.
    expect(button('Invite')!.disabled).toBe(false);
  });
  // A new chat from a summary.
  const pickSummary = async () => {
    const radio = [...document.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find(i => i.closest('label')?.textContent?.includes('Start a new chat from a summary'))!;
    expect(radio).toBeTruthy();
    await act(async () => { radio.click(); });
  };
  const setField = async (el: HTMLTextAreaElement | HTMLInputElement, text: string) => {
    await act(async () => {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  it('offers both ways in, today\'s first, each tile\'s description right under its label', async () => {
    await draw(false);
    const tiles = [...document.querySelectorAll('.ifs-way')];
    expect(tiles.map(t => t.querySelector('.ifs-way-h')?.textContent)).toEqual(['Invite into this chat', 'Start a new chat from a summary']);
    // Label and description in one column of their own, so the description follows its label, never the tile's middle.
    for (const t of tiles) expect(t.querySelector('.ifs-way-text')?.children[1]?.className).toBe('ifs-way-d');
    expect(tiles[0].getAttribute('data-selected')).not.toBeNull();
    expect(button('Write summary')).toBeUndefined();
  });

  it("never names the new chat after this one: no suggested name leaves it blank, and a blank name is sent blank (Bugbot, #2799)", async () => {
    await draw(false);
    await typeAndEnter('sammy@example.com');
    await pickSummary();
    s.summary.mockResolvedValueOnce({ title: '', summary: '## Goal\nFix the 401', messages: 12, earlierLeftOut: false });
    await press(button('Write summary')!);
    expect(document.querySelector<HTMLInputElement>('.ifs-name input')!.value).toBe('');
    await press(button('Start chat')!);
    expect(s.fromSummary).toHaveBeenCalledWith('p1', expect.objectContaining({ title: '' }));
    expect(JSON.stringify(s.fromSummary.mock.calls)).not.toContain('Checkout moonshot');
  });

  it('writes the summary with the steer, lets the owner edit it, and starts the new chat with the people picked', async () => {
    const { onClose } = await draw(false);
    await typeAndEnter('sammy@example.com');
    await pickSummary();
    expect(document.body.textContent).toContain("see this chat, or anything in it you leave out");
    await setField(document.querySelector<HTMLTextAreaElement>('.ifs-focus textarea')!, 'the auth bug');
    let answer!: (v: unknown) => void;
    s.summary.mockReturnValue(new Promise(r => { answer = r; }));
    await press(button('Write summary')!);
    expect(s.summary).toHaveBeenCalledWith('p1', 'main', 'the auth bug');
    expect(document.body.textContent).toContain('Writing a summary of this chat');
    expect(button('Start chat')!.disabled).toBe(true);
    await act(async () => { answer({ title: 'Reorder 401 on checkout', summary: '## Goal\nFix the 401', messages: 12, earlierLeftOut: false }); });
    const area = document.querySelector<HTMLTextAreaElement>('.ifs-summary textarea')!;
    expect(area.value).toBe('## Goal\nFix the 401');
    expect(document.querySelector<HTMLInputElement>('.ifs-name input')!.value).toBe('Reorder 401 on checkout');
    await setField(area, '## Goal\nFix the 401 for SSO users');
    await press(button('Start chat')!);
    expect(s.fromSummary).toHaveBeenCalledWith('p1', { workstream: 'main', title: 'Reorder 401 on checkout', summary: '## Goal\nFix the 401 for SSO users', emails: ['sammy@example.com'], fullAccessAck: false });
    expect(onClose).toHaveBeenCalled();
    expect(s.navigate).toHaveBeenCalledWith(expect.stringContaining('main-2'));
    expect(s.invite).not.toHaveBeenCalled();
  });

  it("a new chat from a summary offers the same people as Invite and says who can't use shared chats yet", async () => {
    await draw(false);
    const input = document.querySelector<HTMLInputElement>('.mpc-invite-field input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'of');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => setTimeout(r, 200));
    });
    expect(s.search).toHaveBeenCalledWith('of', 'chat-invite');
    await typeAndEnter('off@example.com');
    await pickSummary();
    await press(button('Write summary')!);
    s.fromSummary.mockRejectedValue({ response: { status: 409, data: {
      error: "Shared chats aren't on yet for anyone named, so they couldn't open this chat.", code: 'nobody-invited',
      refused: [{ email: 'off@example.com', code: 'not-enabled' }],
    } } });
    await press(button('Start chat')!);
    expect(document.body.textContent).toContain("off@example.com can't use shared chats yet, so they couldn't open this one.");
    expect(s.navigate).not.toHaveBeenCalled();
  });

  it('on a Full access chat, Start chat waits for the confirm and sends it; Back leaves a summary being written to finish, and coming back waits on it', async () => {
    await draw(true);
    await typeAndEnter('sammy@example.com');
    await pickSummary();
    expect(document.body.textContent).not.toContain('This chat has Full access', );
    let answer!: (v: unknown) => void;
    s.summary.mockReturnValueOnce(new Promise(r => { answer = r; }));
    await press(button('Write summary')!);
    await press(button('Back')!);
    expect(button('Write summary')).toBeTruthy();
    // The box writes one at a time: the same focus waits on the call already out rather than asking again.
    await press(button('Write summary')!);
    expect(s.summary).toHaveBeenCalledTimes(1);
    await act(async () => { answer({ title: 'Reorder 401 on checkout', summary: '## Goal\nFix the 401', messages: 12, earlierLeftOut: false }); });
    expect(document.body.textContent).toContain('The new chat starts on it too');
    expect(button('Start chat')!.disabled).toBe(true);
    const ack = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(i => i.closest('label')?.textContent?.includes('I understand'))!;
    await act(async () => { ack.click(); });
    await press(button('Start chat')!);
    expect(s.fromSummary).toHaveBeenCalledWith('p1', expect.objectContaining({ fullAccessAck: true }));
  });

  it('a start that made the chat but could not finish says so and opens that chat, never a second one', async () => {
    s.fromSummary.mockRejectedValue({ response: { status: 409, data: { error: 'Nobody named could be invited. The new chat main-2 started without them: invite them from it.', code: 'not-invited', workstream: 'main-2', refused: [] } } });
    const { onClose } = await draw(false);
    await typeAndEnter('sammy@example.com');
    await pickSummary();
    await press(button('Write summary')!);
    await press(button('Start chat')!);
    expect(document.body.textContent).toContain('started without them');
    expect(button('Start chat')).toBeUndefined();
    await press(button('Open the new chat')!);
    expect(onClose).toHaveBeenCalled();
    expect(s.navigate).toHaveBeenCalledWith(expect.stringContaining('main-2'));
    expect(s.fromSummary).toHaveBeenCalledTimes(1);
  });

  it('Back keeps the edited draft: Review summary returns to it, a new focus or Rewrite writes another', async () => {
    await draw(false);
    await typeAndEnter('sammy@example.com');
    await pickSummary();
    await press(button('Write summary')!);
    await setField(document.querySelector<HTMLTextAreaElement>('.ifs-summary textarea')!, '## Goal\nMy edits');
    await press(button('Back')!);
    await press(button('Review summary')!);
    expect(s.summary).toHaveBeenCalledTimes(1);
    expect(document.querySelector<HTMLTextAreaElement>('.ifs-summary textarea')!.value).toBe('## Goal\nMy edits');
    await press(button('Back')!);
    await setField(document.querySelector<HTMLTextAreaElement>('.ifs-focus textarea')!, 'just the tests');
    await press(button('Write summary')!);
    expect(s.summary).toHaveBeenCalledTimes(2);
  });

  it('a Rewrite abandoned with Back never replaces the edited draft: Review summary reopens it at once (Bugbot, Devin, #2799)', async () => {
    await draw(false);
    await typeAndEnter('sammy@example.com');
    await pickSummary();
    await press(button('Write summary')!);
    await setField(document.querySelector<HTMLTextAreaElement>('.ifs-summary textarea')!, '## Goal\nMy edits');
    let answer!: (v: unknown) => void;
    s.summary.mockReturnValueOnce(new Promise(r => { answer = r; }));
    await press(document.querySelector<HTMLElement>('.ifs-rewrite')!);
    await press(button('Back')!);
    await press(button('Review summary')!);
    expect(document.querySelector<HTMLTextAreaElement>('.ifs-summary textarea')!.value).toBe('## Goal\nMy edits');
    await act(async () => { answer({ title: 'Other', summary: '## Goal\nThe rewrite', messages: 12, earlierLeftOut: false }); });
    expect(document.querySelector<HTMLTextAreaElement>('.ifs-summary textarea')!.value).toBe('## Goal\nMy edits');
    expect(s.summary).toHaveBeenCalledTimes(2);
  });

  it('a start that refused someone says who and why, then opens the new chat', async () => {
    s.fromSummary.mockResolvedValue({ workstream: 'main-2', title: 'Reorder 401 on checkout', invited: [{}], refused: [{ email: 'priya@example.com', code: 'unknown-user' }] });
    const { onClose } = await draw(false);
    await typeAndEnter('sammy@example.com');
    await pickSummary();
    await press(button('Write summary')!);
    await press(button('Start chat')!);
    expect(document.body.textContent).toContain('priya@example.com');
    expect(onClose).not.toHaveBeenCalled();
    await press(button('Open the new chat')!);
    expect(s.navigate).toHaveBeenCalledWith(expect.stringContaining('main-2'));
  });

  it("a rewrite renames the chat with its own suggestion, unless the owner typed a name", async () => {
    await draw(false);
    await typeAndEnter('sammy@example.com');
    await pickSummary();
    await press(button('Write summary')!);
    const name = () => document.querySelector<HTMLInputElement>('.ifs-name input')!;
    expect(name().value).toBe('Reorder 401 on checkout');
    s.summary.mockResolvedValueOnce({ title: 'SSO test plan', summary: '## Goal\nTest it', messages: 12, earlierLeftOut: false });
    await press([...document.querySelectorAll<HTMLElement>('.mpc-invite-dialog a, .mpc-invite-dialog [role=link], .mpc-invite-dialog button')].find(e => e.textContent?.trim() === 'Rewrite')!);
    expect(name().value).toBe('SSO test plan');
    await setField(name(), 'My name');
    s.summary.mockResolvedValueOnce({ title: 'Another', summary: '## Goal\nAgain', messages: 12, earlierLeftOut: false });
    await press([...document.querySelectorAll<HTMLElement>('.mpc-invite-dialog a, .mpc-invite-dialog [role=link], .mpc-invite-dialog button')].find(e => e.textContent?.trim() === 'Rewrite')!);
    expect(name().value).toBe('My name');
  });

  it('a new focus while a summary is still out is asked for once that one ends', async () => {
    await draw(false);
    await typeAndEnter('sammy@example.com');
    await pickSummary();
    let first!: (v: unknown) => void;
    s.summary.mockReturnValueOnce(new Promise(r => { first = r; }));
    await press(button('Write summary')!);
    await press(button('Back')!);
    await setField(document.querySelector<HTMLTextAreaElement>('.ifs-focus textarea')!, 'just the tests');
    await press(button('Write summary')!);
    expect(s.summary).toHaveBeenCalledTimes(1);
    s.summary.mockResolvedValueOnce({ title: 'Tests', summary: '## Goal\nTest it', messages: 12, earlierLeftOut: false });
    await act(async () => { first({ title: 'Old', summary: '## Goal\nOld', messages: 12, earlierLeftOut: false }); });
    expect(s.summary).toHaveBeenLastCalledWith('p1', 'main', 'just the tests');
    expect(document.querySelector<HTMLTextAreaElement>('.ifs-summary textarea')!.value).toBe('## Goal\nTest it');
  });

  it('closing the dialog while a summary is out never asks for the focus queued behind it (Bugbot, #2799)', async () => {
    await draw(false);
    await typeAndEnter('sammy@example.com');
    await pickSummary();
    let first!: (v: unknown) => void;
    s.summary.mockReturnValueOnce(new Promise(r => { first = r; }));
    await press(button('Write summary')!);
    await press(button('Back')!);
    await setField(document.querySelector<HTMLTextAreaElement>('.ifs-focus textarea')!, 'just the tests');
    await press(button('Write summary')!);
    act(() => root.unmount());
    await act(async () => { first({ title: 'Old', summary: '## Goal\nOld', messages: 12, earlierLeftOut: false }); });
    expect(s.summary).toHaveBeenCalledTimes(1);
  });

  it('once a start kept the new chat, the review offers no Rewrite and says the chat has started', async () => {
    s.fromSummary.mockRejectedValue({ response: { status: 409, data: { error: 'Nobody named could be invited. The new chat main-2 started without them: invite them from it.', code: 'not-invited', workstream: 'main-2', refused: [] } } });
    await draw(false);
    await typeAndEnter('sammy@example.com');
    await pickSummary();
    await press(button('Write summary')!);
    await press(button('Start chat')!);
    expect(document.body.textContent).toContain('The new chat has started from this summary');
    expect([...document.querySelectorAll('.mpc-invite-dialog a, .mpc-invite-dialog [role=link]')].some(e => e.textContent?.trim() === 'Rewrite')).toBe(false);
  });

  it('says why a summary could not be written, back on the first step', async () => {
    s.summary.mockRejectedValue({ response: { status: 409, data: { error: "This box's agent needs an update before it can write a summary.", code: 'runner-update' } } });
    await draw(false);
    await typeAndEnter('sammy@example.com');
    await pickSummary();
    await press(button('Write summary')!);
    expect(document.body.textContent).toContain("needs an update before it can write a summary");
    expect(button('Write summary')).toBeTruthy();
  });
});
