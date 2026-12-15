// @vitest-environment jsdom
// Multiplayer chat, a member who lost a chat (ChatRemoved.tsx, chat/chatMemberships.ts, chatToasts.ts): a chat
// ends only on the server's word (ended[]), the removed view gives back the draft they were writing, and
// each toast is said once.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMembershipEnded, ChatMembershipView } from '../../services/api';

const s = vi.hoisted(() => ({ add: vi.fn(), user: { id: 'u2' } as { id: string } | null }));
vi.mock('./sidebarToastActions', () => ({ addSidebarToast: s.add }));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ user: s.user }) }));

import { ChatRemoved } from './ChatRemoved';
import { endedOf, newlyEnded } from '../../chat/chatMemberships';
import { keepDraftAtLoss, resetUnsent } from '../../chat/chatUnsent';
import { EMPTY_NEW_CHAT_DRAFT, writeNewChatDraft } from '../../chat/newChatDraft';
import { writeDraft, storage } from '../../chat/useHandedDraft';
import { resetChatToasts, toastRemoved } from './chatToasts';

const chat = (memberId: string, over: Partial<ChatMembershipView> = {}): ChatMembershipView => ({
  memberId, projectId: 'p1', projectName: 'termag', workstream: 'main', title: 'Checkout moonshot',
  owner: { id: 'u1', name: 'Jo Avery' }, canApprove: false, joinedAt: '2026-12-08T15:00:00Z', fullAccess: false, ...over,
});
const removed: ChatMembershipEnded = {
  memberId: 'm1', projectId: 'p1', workstream: 'main', title: 'Checkout moonshot', owner: { id: 'u1', name: 'Jo Avery' },
  status: 'removed', endedAt: '2026-12-08T16:02:00Z',
};

let host: HTMLDivElement;
let root: Root;
let at = '';
let state: unknown = null;
function Where() { const l = useLocation(); at = l.pathname; state = l.state; return null; }
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  s.add.mockReset();
  s.user = { id: 'u2' };
  resetUnsent();
  resetChatToasts();
  localStorage.clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const draw = (ended: ChatMembershipEnded) => act(() => root.render(
  <MemoryRouter initialEntries={['/p/p1']}>
    <Routes><Route path="*" element={<><ChatRemoved ended={ended} /><Where /></>} /></Routes>
  </MemoryRouter>,
));
const button = (name: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === name) as HTMLButtonElement;

describe('endings', () => {
  it('tells only the endings of chats the last read had the person in', () => {
    expect(newlyEnded([chat('m1')], [removed, { ...removed, memberId: 'm7' }])).toEqual([removed]);
    expect(newlyEnded([], [removed])).toEqual([]);
  });

  it("finds the newest ending for a chat", () => {
    const snap = { loaded: true, invites: [], chats: [], ended: [{ ...removed, status: 'left' as const, endedAt: '2026-12-01T00:00:00Z' }, removed] };
    expect(endedOf(snap, 'p1', 'main')?.status).toBe('removed');
    expect(endedOf(snap, 'p1', 'other')).toBeNull();
  });
});

describe('ChatRemoved', () => {
  it('says who removed them, and gives back the draft they were writing', async () => {
    writeDraft(storage(), 'p1|main', 'And add it to the email too?');
    keepDraftAtLoss('u2', 'p1|main');
    draw(removed);
    expect(host.textContent).toContain('You\'re no longer in “Checkout moonshot”');
    expect(host.textContent).toContain('Jo Avery removed you from this chat at');
    expect(host.textContent).toContain('What you were writing');
    expect(host.textContent).toContain('And add it to the email too?');
    await act(async () => { button('Start a new session with it').click(); });
    expect(at).toBe('/new');
    expect(state).toEqual({ draft: 'And add it to the email too?' });
  });

  it('shows the draft as it was last kept, and none once it was sent or wiped (Bugbot, #2692)', () => {
    writeDraft(storage(), 'p1|main', 'Half a thought');
    keepDraftAtLoss('u2', 'p1|main');
    writeDraft(storage(), 'p1|main', '');
    keepDraftAtLoss('u2', 'p1|main');
    draw(removed);
    expect(host.textContent).not.toContain('Half a thought');
  });

  it("never shows what another account in this browser wrote (Devin, #2692)", () => {
    writeDraft(storage(), 'p1|main', 'Not mine');
    keepDraftAtLoss('u3', 'p1|main');
    writeDraft(storage(), 'p1|main', 'A draft someone else left');
    draw(removed);
    expect(host.textContent).not.toContain('Not mine');
    expect(host.textContent).not.toContain('A draft someone else left');
    expect(button('Back to your sessions')).toBeTruthy();
  });

  it("puts the New session draft this account left first, so starting with these words doesn't lose it (Devin, #2692)", async () => {
    writeDraft(storage(), 'p1|main', 'Can you rebase?');
    keepDraftAtLoss('u2', 'p1|main');
    writeNewChatDraft(localStorage, 'u2', { ...EMPTY_NEW_CHAT_DRAFT, message: 'Look at the flaky test' });
    draw(removed);
    await act(async () => { button('Start a new session with it').click(); });
    expect(state).toEqual({ draft: 'Look at the flaky test\n\nCan you rebase?' });
  });

  it('words it without a title it never had', () => {
    draw({ ...removed, title: undefined });
    expect(host.textContent).toContain("You're no longer in this chat");
  });

  it('offers the way home when nothing was waiting', async () => {
    draw(removed);
    expect(host.textContent).not.toContain('What you were writing');
    await act(async () => { button('Back to your sessions').click(); });
    expect(at).toBe('/');
  });
});

describe('toasts', () => {
  it('says each removal once, and never a leave', () => {
    toastRemoved(removed);
    toastRemoved(removed);
    toastRemoved({ ...removed, memberId: 'm9', status: 'left' });
    expect(s.add).toHaveBeenCalledTimes(1);
    expect(s.add.mock.calls[0][0]).toEqual({ title: 'Jo removed you', description: 'from Checkout moonshot' });
  });
});
