// @vitest-environment jsdom
// A cold page load asks for the chat's history beside GET /api/projects
// (ChatRoute, chat/chatHistoryPreload.ts): only when the tab last had this
// very chat open, which only a live SDK chat is noted for.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A stable snapshot: React re-renders forever on a new array each call.
const NO_BOXES: unknown[] = [];

const mocks = vi.hoisted(() => ({
  projects: [] as unknown[],
  last: null as null | { projectId: string; workstream: string },
  preload: vi.fn(),
  drop: vi.fn(),
}));

vi.mock('../../contexts/ProjectContext', () => ({ useProjects: () => ({ projects: mocks.projects }) }));
vi.mock('react-router-dom', async importOriginal => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useParams: () => ({ projectId: 'p1' }),
  useSearchParams: () => [new URLSearchParams('ws=main')],
}));
vi.mock('../../chat/archive', () => ({ archivedChatOpen: () => 'none', readRunningBox: () => null, recoveryForOpen: () => null, subscribeRunningBoxes: () => () => {} }));
vi.mock('../../chat/simpleChat', () => ({ isSdkChat: () => true }));
vi.mock('../../chat/fileChat', () => ({ noteLastChat: () => {}, readLastChat: () => mocks.last }));
vi.mock('../../chat/chatHistoryPreload', () => ({ preloadHistory: mocks.preload, dropPreload: mocks.drop }));
vi.mock('../../services/boxFeed', () => ({ boxFeed: { subscribe: () => () => {}, getSnapshot: () => NO_BOXES, hasLoaded: () => true } }));
vi.mock('./ChatView', () => ({ ChatView: () => null }));
vi.mock('./RunningBoxRecovery', () => ({ RunningBoxRecoveryView: () => null }));
vi.mock('./SdkChatView', () => ({ SdkChatView: () => null }));
vi.mock('./ReopeningChatView', () => ({ ReopeningChatView: () => null }));

import { ChatRoute } from './ChatRoute';
import { resetReopenWakesForTests, saveReopenWake } from '../../chat/reopenWake';

const PROJECT = { id: 'p1', name: 'web', instanceId: null, repoUrl: null, setupStatus: 'ready', workflows: [], workstreams: [] };

let root: Root;
let container: HTMLDivElement;

async function render() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(<ChatRoute />); });
  await act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); });
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  mocks.projects = [];
  mocks.last = null;
  mocks.preload.mockReset();
  mocks.drop.mockReset();
  resetReopenWakesForTests();
});

afterEach(() => { act(() => root.unmount()); container.remove(); });

describe('ChatRoute: the history beside the projects list', () => {
  it('asks for the chat the tab last had open before the projects list says it is an SDK chat', async () => {
    mocks.last = { projectId: 'p1', workstream: 'main' };
    await render();
    expect(mocks.preload).toHaveBeenCalledWith('p1', 'main');
  });

  it('does not ask for a chat the tab did not last have open (the file view may have been what was showing)', async () => {
    mocks.last = { projectId: 'p2', workstream: 'main' };
    await render();
    expect(mocks.preload).not.toHaveBeenCalled();
  });

  it('does not ask when the projects list is already there: the view asks itself', async () => {
    mocks.last = { projectId: 'p1', workstream: 'main' };
    mocks.projects = [PROJECT];
    await render();
    expect(mocks.preload).not.toHaveBeenCalled();
  });

  it('does not ask for a chat still archived while its box wakes (reopenWake): it would only cache the refusal (Devin on #2397)', async () => {
    mocks.last = { projectId: 'p1', workstream: 'main' };
    saveReopenWake('p1', { name: 'web', boxId: 'b1', boxName: 'olive' });
    await render();
    expect(mocks.preload).not.toHaveBeenCalled();
  });

  it('drops a preload the project turns out not to be a live SDK chat for: nothing will take it', async () => {
    mocks.last = { projectId: 'p1', workstream: 'main' };
    mocks.projects = [PROJECT];
    await render();
    expect(mocks.drop).toHaveBeenCalledWith('p1', 'main');
  });
});
