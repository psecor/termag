// @vitest-environment jsdom
// A chat that isn't yours and you weren't in (multiplayer chat, mock v3.2 screen 8) reads "This chat isn't
// available" once the projects have loaded, even when you have none of your own.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const NO_BOXES: unknown[] = [];
const NONE: unknown[] = [];
const mocks = vi.hoisted(() => ({ projectsLoaded: false }));

vi.mock('../../contexts/ProjectContext', () => ({ useProjects: () => ({ projects: NONE, projectsLoaded: mocks.projectsLoaded }) }));
vi.mock('react-router-dom', async importOriginal => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useParams: () => ({ projectId: 'p1' }),
  useSearchParams: () => [new URLSearchParams('ws=main')],
}));
vi.mock('../../chat/archive', () => ({ archivedChatOpen: () => 'none', readRunningBox: () => null, recoveryForOpen: () => null, subscribeRunningBoxes: () => () => {} }));
vi.mock('../../chat/simpleChat', () => ({ isSdkChat: () => true }));
vi.mock('../../chat/fileChat', () => ({ noteLastChat: () => {}, readLastChat: () => null }));
vi.mock('../../chat/chatHistoryPreload', () => ({ preloadHistory: () => {}, dropPreload: () => {} }));
vi.mock('../../services/boxFeed', () => ({ boxFeed: { subscribe: () => () => {}, getSnapshot: () => NO_BOXES, hasLoaded: () => true } }));
const MEMBERSHIPS = { on: true, loaded: true, invites: [], chats: [], ended: [] };
vi.mock('../../chat/chatMemberships', () => ({
  useChatMemberships: () => MEMBERSHIPS, membershipOf: () => null, endedOf: () => null, memberChatProject: () => null,
}));
vi.mock('./ChatInvites', () => ({ ChatUnavailable: () => <div className="test-unavailable" />, inviteHref: (id: string) => `/invite/${id}` }));
vi.mock('./ChatRemoved', () => ({ ChatRemoved: () => null }));
vi.mock('./ChatView', () => ({ ChatView: () => <div className="test-chat-view" /> }));
vi.mock('./RunningBoxRecovery', () => ({ RunningBoxRecoveryView: () => null }));
vi.mock('./SdkChatView', () => ({ SdkChatView: () => null }));
vi.mock('./ReopeningChatView', () => ({ ReopeningChatView: () => null }));

import { ChatRoute } from './ChatRoute';

let root: Root;
let container: HTMLDivElement;

async function render() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(<ChatRoute />); });
}

beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); });
afterEach(() => { act(() => root.unmount()); container.remove(); });

describe("ChatRoute: a chat that isn't available", () => {
  it('says so to someone with no projects of their own, once their projects have loaded', async () => {
    mocks.projectsLoaded = true;
    await render();
    expect(container.querySelector('.test-unavailable')).not.toBeNull();
    expect(container.querySelector('.test-chat-view')).toBeNull();
  });

  it('waits for the projects first', async () => {
    mocks.projectsLoaded = false;
    await render();
    expect(container.querySelector('.test-unavailable')).toBeNull();
  });
});
