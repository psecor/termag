// @vitest-environment jsdom
// Multiplayer chat, the invitee's side (ChatInvites.tsx, chat/chatMemberships.ts): the sidebar's invites with
// Join and decline, the invite's card with Join the chat, Shared with me, and the chat view's project for a member.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const s = vi.hoisted(() => ({
  on: true,
  invites: vi.fn(),
  memberships: vi.fn(),
  accept: vi.fn(),
  decline: vi.fn(),
}));
vi.mock('../../services/api', async () => {
  const actual = await vi.importActual<typeof import('../../services/api')>('../../services/api');
  return { ...actual, chatPeopleApi: { ...actual.chatPeopleApi, invites: s.invites, memberships: s.memberships, accept: s.accept, decline: s.decline } };
});
vi.mock('../../flags', async () => {
  const actual = await vi.importActual<typeof import('../../flags')>('../../flags');
  return { ...actual, useFlag: <T,>(key: string, fallback: T) => (key === 'chat-multiplayer-enabled' ? s.on as T : fallback) };
});

import { ChatInviteCard, ChatInvitesList, SharedChatsGroup, inviteAge, inviteIdIn, openProjectId } from './ChatInvites';
import { memberChatProject, onChatRemoved, reloadChatMemberships, resetChatMemberships } from '../../chat/chatMemberships';
import { isSdkChat } from '../../chat/simpleChat';
import { addSidebarToast } from './sidebarToastActions';
import { snackbarQueue } from '@launchpad-ui/components';
import { ChatChromeProvider } from './chatChrome';

const invite = {
  memberId: 'm1', projectId: 'p1', workstream: 'main', title: 'Checkout moonshot', owner: { id: 'u1', name: 'Jo Avery' },
  invitedAt: new Date().toISOString(), fullAccess: true,
};
const membership = {
  memberId: 'm1', projectId: 'p1', projectName: 'termag', workstream: 'main', title: 'Checkout moonshot',
  owner: { id: 'u1', name: 'Jo Avery' }, canApprove: false, joinedAt: '2026-12-08T15:00:00Z', fullAccess: true,
};

let host: HTMLDivElement;
let root: Root;
let at = '';
function Where() { const l = useLocation(); at = l.pathname + l.search; return null; }
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetChatMemberships();
  s.on = true;
  s.invites.mockReset().mockResolvedValue([invite]);
  s.memberships.mockReset().mockResolvedValue({ chats: [], ended: [] });
  s.accept.mockReset().mockResolvedValue({ projectId: 'p1', workstream: 'main' });
  s.decline.mockReset().mockResolvedValue({ status: 'declined' });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetChatMemberships();
});

async function draw(path: string) {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <ChatInvitesList />
        <ul><SharedChatsGroup /></ul>
        <Routes>
          <Route path="/invite/:memberId" element={<ChatInviteCard />} />
          <Route path="*" element={null} />
        </Routes>
        <Where />
      </MemoryRouter>,
    );
  });
}
const button = (name: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === name || b.getAttribute('aria-label') === name) as HTMLButtonElement;

describe('ChatInvites', () => {
  it('has the Sessions button on a phone, outside the centred card, while the invite loads and after', async () => {
    const drawer = { mode: 'drawer' as const, historyOpen: false, openHistory: () => {}, closeHistory: () => {} };
    const page = () => act(async () => {
      root.render(
        <ChatChromeProvider value={drawer}>
          <MemoryRouter initialEntries={['/invite/m1']}>
            <Routes><Route path="/invite/:memberId" element={<ChatInviteCard />} /></Routes>
          </MemoryRouter>
        </ChatChromeProvider>,
      );
    });
    let release: (v: typeof invite[]) => void = () => {};
    s.invites.mockReset().mockReturnValue(new Promise(r => { release = r; }));
    await page();
    const sessions = () => host.querySelector('.mpc-invite-page > .chat-history-btn');
    expect(host.querySelector('.mpc-landing[aria-busy]')).not.toBeNull();
    expect(sessions()).not.toBeNull();
    await act(async () => { release([invite]); });
    expect(host.querySelector('.mpc-landing-card')).not.toBeNull();
    expect(sessions()).not.toBeNull();
    expect(host.querySelector('.mpc-landing .chat-history-btn')).toBeNull();
  });

  it('lists an invite with who sent it, and Join opens its card', async () => {
    await draw('/');
    expect(host.textContent).toContain('1 invite');
    expect(host.textContent).toContain('Checkout moonshot');
    expect(host.textContent).toContain('Jo · now');
    await act(async () => { button('Join').click(); });
    expect(at).toBe('/invite/m1');
    expect(host.textContent).toContain('Jo Avery invited you to “Checkout moonshot”');
    expect(host.textContent).toContain('(now Full access)');
  });

  it('keeps the toast region while an invite is listed (Bugbot, #2692)', async () => {
    await draw('/');
    expect(host.textContent).toContain('1 invite');
    await act(async () => { addSidebarToast({ title: 'Jo removed you' }); });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect([...document.querySelectorAll('.sb-toast')].map(t => t.textContent)).toEqual([expect.stringContaining('Jo removed you')]);
    for (const t of [...snackbarQueue.visibleToasts]) snackbarQueue.close(t.key);
  });

  it('declines from the sidebar', async () => {
    await draw('/');
    await act(async () => { button('Decline Checkout moonshot').click(); });
    expect(s.decline).toHaveBeenCalledWith('m1');
    expect(host.textContent).not.toContain('1 invite');
  });

  it("joins from the card and opens the chat, which Shared with me then lists", async () => {
    await draw('/invite/m1');
    s.invites.mockResolvedValue([]);
    s.memberships.mockResolvedValue({ chats: [membership], ended: [] });
    await act(async () => { button('Join the chat').click(); });
    expect(s.accept).toHaveBeenCalledWith('m1');
    expect(at).toBe('/p/p1');
    expect(host.textContent).toContain('Shared with me');
    expect(host.querySelector('a.sc')?.getAttribute('aria-current')).toBe('page');
  });

  it("says a chat isn't available when the invite is gone, with no title or owner", async () => {
    s.invites.mockResolvedValue([]);
    await draw('/invite/zz');
    expect(host.textContent).toContain("This chat isn't available");
    expect(host.textContent).not.toContain('Jo');
  });

  it('reads nothing with the flag off', async () => {
    s.on = false;
    await draw('/');
    expect(s.invites).not.toHaveBeenCalled();
    expect(host.textContent).toBe('');
  });

  it("says an invite link isn't available with the flag off, rather than spinning", async () => {
    s.on = false;
    await draw('/invite/m1');
    expect(host.textContent).toContain("This chat isn't available");
  });

  it('names the login of the chat it runs', async () => {
    s.invites.mockResolvedValue([{ ...invite, provider: 'codex' }]);
    await draw('/invite/m1');
    expect(host.textContent).toContain('their Codex login');
  });

  it("keeps the sidebar up on a malformed /p/ link, and reads it as no chat open", async () => {
    s.memberships.mockResolvedValue({ chats: [membership], ended: [] });
    await draw('/p/%E0%A4%A');
    expect(host.textContent).toContain('Shared with me');
    expect(host.querySelector('a.sc')?.getAttribute('aria-current')).toBeNull();
    expect(openProjectId('/p/%E0%A4%A')).toBe('');
    expect(openProjectId('/p/p%201')).toBe('p 1');
    expect(openProjectId('/settings')).toBe('');
  });

  it("starts another invite's card fresh, and a join that answers after you've moved on doesn't take you", async () => {
    const other = { ...invite, memberId: 'm2', title: 'Search revamp' };
    s.invites.mockResolvedValue([invite, other]);
    let answer: (v: { projectId: string; workstream: string }) => void = () => {};
    s.accept.mockReturnValue(new Promise(r => { answer = r; }));
    await draw('/invite/m1');
    await act(async () => { button('Join the chat').click(); });
    expect(button('Join the chat').disabled || button('Join the chat').getAttribute('aria-disabled') === 'true').toBe(true);
    await act(async () => { [...host.querySelectorAll('button')].filter(b => b.textContent?.trim() === 'Join')[1].click(); });
    expect(at).toBe('/invite/m2');
    expect(host.textContent).toContain('“Search revamp”');
    expect(button('Join the chat').disabled || button('Join the chat').getAttribute('aria-disabled') === 'true').toBe(false);
    await act(async () => { answer({ projectId: 'p1', workstream: 'main' }); });
    expect(at).toBe('/invite/m2');
  });

  it("keeps each sidebar decline to its own row while another is in flight", async () => {
    const other = { ...invite, memberId: 'm2', title: 'Search revamp' };
    s.invites.mockResolvedValue([invite, other]);
    const answers: Record<string, () => void> = {};
    s.decline.mockImplementation((id: string) => new Promise(r => { answers[id] = () => r({ status: 'declined' }); }));
    await draw('/');
    const off = (name: string) => button(name).disabled || button(name).getAttribute('aria-disabled') === 'true';
    await act(async () => { button('Decline Checkout moonshot').click(); });
    await act(async () => { button('Decline Search revamp').click(); });
    expect(off('Decline Checkout moonshot')).toBe(true);
    expect(off('Decline Search revamp')).toBe(true);
    await act(async () => { answers.m2(); });
    expect(off('Decline Checkout moonshot')).toBe(true);
    expect(host.textContent).not.toContain('Search revamp');
  });

  it("reads the invites again when a decline from the card fails, so a withdrawn one goes", async () => {
    await draw('/invite/m1');
    s.decline.mockRejectedValue(new Error('gone'));
    s.invites.mockResolvedValue([]);
    await act(async () => { button('Decline').click(); });
    expect(host.textContent).not.toContain('1 invite');
  });

  it('reads a malformed invite link as no invite', () => {
    expect(inviteIdIn('/invite/m%201')).toBe('m 1');
    expect(inviteIdIn('/invite/%E0%A4%A')).toBe('');
    expect(inviteIdIn('/p/x')).toBe('');
  });

  it("says a removal the server reports once, with the title last seen, and never one a chat only dropped out of", async () => {
    s.memberships.mockResolvedValue({ chats: [membership, { ...membership, memberId: 'm2', workstream: 'b' }], ended: [] });
    await draw('/');
    const told = vi.fn();
    const off = onChatRemoved(told);
    // m2 just drops out of chats[] (its owner archived it): no ending, nothing said.
    const ended = { memberId: 'm1', projectId: 'p1', workstream: 'main', owner: { id: 'u1', name: 'Jo Avery' }, status: 'removed', endedAt: '2026-12-08T16:02:00Z' };
    s.memberships.mockResolvedValue({ chats: [], ended: [ended] });
    await act(async () => { await reloadChatMemberships(); });
    await act(async () => { await reloadChatMemberships(); });
    off();
    expect(told).toHaveBeenCalledTimes(1);
    expect(told.mock.calls[0][0]).toMatchObject({ memberId: 'm1', status: 'removed', title: 'Checkout moonshot' });
    expect(host.textContent).not.toContain('Shared with me');
  });

  it('says how long ago', () => {
    const now = new Date('2026-12-08T16:00:00Z');
    expect(inviteAge('2026-12-08T15:59:40Z', now)).toBe('now');
    expect(inviteAge('2026-12-08T15:10:00Z', now)).toBe('50m');
    expect(inviteAge('2026-12-08T13:00:00Z', now)).toBe('3h');
    expect(inviteAge('2026-12-07T12:00:00Z', now)).toBe('yesterday');
  });
});

describe('memberChatProject', () => {
  it("is that one chat, as a collaborator's SDK chat, marked a member's", () => {
    const p = memberChatProject(membership);
    expect(p.role).toBe('collaborator');
    expect(p.chatMember).toEqual({ memberId: 'm1', ownerId: 'u1', ownerName: 'Jo Avery', canApprove: false });
    expect(p.workstreams.map(w => [w.name, w.sessionTitle])).toEqual([['main', 'Checkout moonshot']]);
    expect(isSdkChat(p, 'main')).toBe(true);
    expect(memberChatProject({ ...membership, provider: 'codex-chat' }).workflows[0].provider).toBe('codex-chat');
  });
});
