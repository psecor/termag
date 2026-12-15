// @vitest-environment jsdom
// The recipient chip in a shared chat's composer (chat/peopleOnly.ts, PeopleOnly.tsx).
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../types';

const mocks = vi.hoisted(() => ({
  history: vi.fn(),
  send: vi.fn(),
  members: vi.fn(),
  peopleMessages: vi.fn(),
  postPeople: vi.fn(),
  multiplayer: { on: true },
  noBoxes: [] as unknown[],
}));

vi.mock('../../flags', async () => {
  const actual = await vi.importActual<typeof import('../../flags')>('../../flags');
  return { ...actual, useFlag: <T,>(key: string, fallback: T) => (key === 'chat-multiplayer-enabled' ? mocks.multiplayer.on as T : fallback) };
});
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'sammy', displayName: 'Sammy Lee' } }) }));
vi.mock('../../services/api', async importOriginal => {
  const actual = await importOriginal<typeof import('../../services/api')>();
  return {
    ...actual,
    chatApi: { history: mocks.history, send: mocks.send, reclaim: vi.fn(), interrupt: vi.fn(), openInTerminal: vi.fn(), trust: vi.fn() },
    chatPeopleApi: { ...actual.chatPeopleApi, list: mocks.members, presence: vi.fn(async () => ({})), peopleMessages: mocks.peopleMessages, postPeopleMessage: mocks.postPeople },
    activityApi: { heartbeat: () => Promise.resolve() },
    visitsApi: { record: () => Promise.resolve() },
  };
});
vi.mock('../../contexts/ProjectContext', async importOriginal => ({
  ...(await importOriginal<typeof import('../../contexts/ProjectContext')>()),
  useProjects: () => ({ settleProjectClone: vi.fn(), reloadProjects: vi.fn() }),
}));
vi.mock('../../services/boxFeed', () => ({
  boxFeed: { subscribe: () => () => {}, getSnapshot: () => mocks.noBoxes, hasLoaded: () => true, isGone: () => false, lookFor: () => {} },
}));
vi.mock('../../chat/chatEvents', () => ({ chatEvents: { subscribe: () => () => {}, subscribeReconnect: () => () => {} } }));
vi.mock('../../chat/ClaudeLoginCard', () => ({ ClaudeLoginCard: () => null }));

// React Aria's popover reads a CSP nonce through CSS.escape, which jsdom lacks.
const css = globalThis as { CSS?: { escape?: (s: string) => string } };
css.CSS ??= {};
css.CSS.escape ??= (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, c => `\\${c}`);

import { SdkChatView } from './SdkChatView';

const project = {
  id: 'p1', name: 'web', instanceId: null, repoUrl: null, setupStatus: 'ready', setupError: null, role: 'owner', workflows: [], workstreams: [],
} as unknown as Project;

const history = {
  chatKey: 'p1--main', workstream: 'main', sessionId: 's1', running: false, queued: 0, checkoutReady: true,
  entries: [{ type: 'user', uuid: 'u1', timestamp: '2026-12-10T18:00:00Z', message: { role: 'user', content: [{ type: 'text', text: '<termag-from id="jo" name="Jo Avery" role="owner"/>\nAdd the guard to every route' }] } }],
  turns: [], model: 'sonnet', trust: { trusted: true, reason: 'trusted', mode: 'bypassPermissions' }, canTrust: true,
};

const shared = (latest: string | null) => ({
  you: { role: 'member', memberId: 'm1', canApprove: false },
  owner: { id: 'jo', name: 'Jo Avery', here: true, typing: false, boxName: 'termag-12', boxStatus: 'stopped' },
  members: [{ memberId: 'm1', userId: 'sammy', name: 'Sammy Lee', status: 'joined', invitedAt: '', joinedAt: '', here: true, typing: false }],
  shares: [], fullAccess: false, peopleOnlyLatest: latest,
});

let root: Root;
let container: HTMLDivElement;

async function flush() {
  await act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
}

async function render() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(<MemoryRouter><SdkChatView project={project} workstream="main" /></MemoryRouter>); });
  await flush();
}

async function type(text: string) {
  const input = document.querySelector<HTMLTextAreaElement>('textarea.chat-input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const chip = () => document.querySelector<HTMLButtonElement>('form.chat-composer .pom-chip');

async function pick(label: string) {
  // React Aria opens a menu on Enter from the keyboard, as jsdom can send it.
  await act(async () => { chip()!.focus(); chip()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); chip()!.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true })); });
  await flush();
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"], [role="menuitem"]')].find(i => i.textContent?.includes(label));
  expect(item, `menu item ${label}`).toBeTruthy();
  await act(async () => { item!.click(); });
  await flush();
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  sessionStorage.clear();
  mocks.multiplayer.on = true;
  mocks.history.mockReset().mockResolvedValue(history);
  mocks.send.mockReset().mockResolvedValue({ queued: false, turnId: 't1' });
  mocks.members.mockReset().mockResolvedValue(shared(null));
  mocks.peopleMessages.mockReset().mockResolvedValue([]);
  mocks.postPeople.mockReset().mockImplementation(async (_p: string, _w: string, text: string) => ({ id: 'pm1', from: { userId: 'sammy', name: 'Sammy Lee' }, text, at: '2026-12-10T18:02:00Z', toAgentAt: null }));
});

afterEach(() => { act(() => root.unmount()); container.remove(); });

describe('the recipient chip', () => {
  it('shows in a shared chat on the agent, and not at all in a chat with only its owner', async () => {
    await render();
    expect(chip()?.textContent).toContain('To Claude');
    act(() => root.unmount());
    container.remove();
    mocks.members.mockResolvedValue({ ...shared(null), members: [] });
    await render();
    expect(chip()).toBeNull();
    expect(document.querySelector('.pom-field')).toBeNull();
  });

  it("posts a People only message to the people, never to the agent, keeps the pick, and draws it as people-only", async () => {
    await render();
    await pick('People only');
    expect(chip()?.textContent).toContain('People only');
    expect(document.querySelector<HTMLTextAreaElement>('textarea.chat-input')!.placeholder).toBe("Message Jo. Claude won't answer.");
    await type('Hmm, maybe we should scrap that and go with option 2?');
    const input = document.querySelector<HTMLTextAreaElement>('textarea.chat-input')!;
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    await flush();
    expect(mocks.postPeople).toHaveBeenCalledWith('p1', 'main', 'Hmm, maybe we should scrap that and go with option 2?', expect.any(String));
    expect(mocks.send).not.toHaveBeenCalled();
    expect(input.value).toBe('');
    // Still People only: the pick stays until they change it, here and in this browser.
    expect(chip()?.textContent).toContain('People only');
    expect(localStorage.getItem('termag:chat-to:sammy:p1/main')).toBe('people');
    const bubble = document.querySelector('.sdk-user[data-people-only]');
    expect(bubble?.textContent).toContain('People only');
    expect(bubble?.textContent).toContain('go with option 2?');
  });

  it("keeps the words in the composer while they post, and takes out only what was sent (Devin, #2800)", async () => {
    let finish!: (v: unknown) => void;
    mocks.postPeople.mockImplementationOnce(() => new Promise(r => { finish = r; }));
    await render();
    await pick('People only');
    await type('Option 2?');
    const input = document.querySelector<HTMLTextAreaElement>('textarea.chat-input')!;
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(input.value).toBe('Option 2?');
    await type('Option 2? We can decide tomorrow.');
    await act(async () => { finish({ id: 'pm1', from: { userId: 'sammy', name: 'Sammy Lee' }, text: 'Option 2?', at: '2026-12-10T18:00:00Z', toAgentAt: null }); });
    await flush();
    expect(input.value).toBe('We can decide tomorrow.');
  });

  it('loses nothing when a post fails, and refuses one over the limit before it goes', async () => {
    mocks.postPeople.mockRejectedValueOnce(new Error('HTTP 500'));
    await render();
    await pick('People only');
    await type('Use option 2');
    const input = document.querySelector<HTMLTextAreaElement>('textarea.chat-input')!;
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    await flush();
    expect(input.value).toBe('Use option 2');
    expect(document.body.textContent).toContain('Not sent. Try again.');
    await type('x'.repeat(20_001));
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    await flush();
    expect(mocks.postPeople).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('People-only messages are up to 20,000 characters.');
  });

  it('tries the same words again with the same send id, so a post stored before its answer was lost is taken once (Bugbot, #2800)', async () => {
    mocks.postPeople.mockRejectedValueOnce(new Error('network'));
    await render();
    await pick('People only');
    await type('Use option 2');
    const input = document.querySelector<HTMLTextAreaElement>('textarea.chat-input')!;
    const enter = () => act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    await enter(); await flush();
    await enter(); await flush();
    expect(mocks.postPeople).toHaveBeenCalledTimes(2);
    const [first, second] = mocks.postPeople.mock.calls as unknown as unknown[][];
    expect(second[3]).toBe(first[3]);
    await type('Something else');
    await enter(); await flush();
    expect((mocks.postPeople.mock.calls as unknown as unknown[][])[2][3]).not.toBe(first[3]);
  });

  it('goes back to the agent, which sends as before', async () => {
    localStorage.setItem('termag:chat-to:sammy:p1/main', 'people');
    await render();
    expect(chip()?.textContent).toContain('People only');
    await pick('Claude');
    expect(localStorage.getItem('termag:chat-to:sammy:p1/main')).toBeNull();
    await type('do it');
    const input = document.querySelector<HTMLTextAreaElement>('textarea.chat-input')!;
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    await flush();
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.postPeople).not.toHaveBeenCalled();
  });

  it('draws the also-read line only once the people-only messages it points at are there (Termy, 2026-12-10)', async () => {
    const carried = { ...history, entries: [{ type: 'user', uuid: 'u2', timestamp: '2026-12-10T18:05:00Z', message: { role: 'user', content: [{ type: 'text', text: '<termag-from id="jo" name="Jo Avery" role="owner"/>\n<termag-aside n="1">\nSince your last turn...\nSammy Lee (member): option 2?\n</termag-aside>\nGo with it' }] } }] };
    mocks.history.mockResolvedValue(carried);
    mocks.members.mockResolvedValue(shared(null));
    await render();
    expect(document.body.textContent).toContain('Go with it');
    expect(document.body.textContent).not.toContain('also read');
    act(() => root.unmount()); container.remove();
    mocks.members.mockResolvedValue(shared('pm9'));
    mocks.peopleMessages.mockResolvedValue([{ id: 'pm9', from: { userId: 'sammy', name: 'Sammy Lee' }, text: 'option 2?', at: '2026-12-10T18:04:00Z', toAgentAt: '2026-12-10T18:05:00Z' }]);
    await render();
    await flush();
    expect(document.body.textContent).toContain('also read the people-only message above');
  });

  it("reads the people-only list when the members poll's marker says there is one", async () => {
    mocks.members.mockResolvedValue(shared('pm9'));
    mocks.peopleMessages.mockResolvedValue([{ id: 'pm9', from: { userId: 'jo', name: 'Jo Avery' }, text: "Yeah, let's go with option 2.", at: '2026-12-10T18:03:00Z', toAgentAt: null }]);
    await render();
    await flush();
    expect(mocks.peopleMessages).toHaveBeenCalledWith('p1', 'main');
    const bubble = document.querySelector('.sdk-user[data-people-only]');
    expect(bubble?.textContent).toContain("Yeah, let's go with option 2.");
    expect(bubble?.getAttribute('data-others')).not.toBeNull();
  });
});
