// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../types';

const mocks = vi.hoisted(() => ({
  history: vi.fn(),
  send: vi.fn(),
  models: vi.fn(),
  noBoxes: [] as unknown[],
  frames: [] as Array<(frame: unknown) => void>,
  reconnects: [] as Array<() => void>,
}));

vi.mock('../../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  chatApi: { history: mocks.history, send: mocks.send, reclaim: vi.fn(), interrupt: vi.fn(), openInTerminal: vi.fn(), trust: vi.fn() },
  providersApi: { models: mocks.models },
  activityApi: { heartbeat: () => Promise.resolve() },
  visitsApi: { record: () => Promise.resolve() },
}));
vi.mock('../../contexts/ProjectContext', async importOriginal => ({
  ...(await importOriginal<typeof import('../../contexts/ProjectContext')>()),
  useProjects: () => ({ settleProjectClone: vi.fn(), reloadProjects: vi.fn() }),
}));
vi.mock('../../services/boxFeed', () => ({
  boxFeed: {
    subscribe: () => () => {},
    getSnapshot: () => mocks.noBoxes,
    hasLoaded: () => true,
    isGone: () => false,
    lookFor: () => {},
  },
}));
vi.mock('../../chat/chatEvents', () => ({
  chatEvents: { subscribe: (fn: (frame: unknown) => void) => { mocks.frames.push(fn); return () => {}; }, subscribeReconnect: (fn: () => void) => { mocks.reconnects.push(fn); return () => {}; } },
}));
vi.mock('../../chat/ClaudeLoginCard', () => ({ ClaudeLoginCard: () => <div className="test-login-card" /> }));

import { SdkChatView } from './SdkChatView';
import { resetBackendChoicesForTests } from '../../providers/useBackendChoices';

const project = {
  id: 'p1', name: 'web', instanceId: null, repoUrl: null, setupStatus: 'ready', setupError: null, role: 'owner', workflows: [], workstreams: [],
} as unknown as Project;

/** A Restart's continuation, `main-2`, continuing `main`: no turn of its own yet. */
function continuation(extra: Record<string, unknown> = {}) {
  return {
    chatKey: 'p1--ws2', workstream: 'main-2', sessionId: null, running: false, queued: 0, checkoutReady: true,
    entries: [], turns: [], model: 'sonnet', trust: { trusted: true, reason: 'trusted', mode: 'bypassPermissions' }, canTrust: true,
    continues: { workstream: 'main', title: 'Fix login' },
    ...extra,
  };
}

let root: Root;
let container: HTMLDivElement;

async function flush() {
  await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
}

async function render(p: Project = project, ws = 'main-2') {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<MemoryRouter><SdkChatView project={p} workstream={ws} /></MemoryRouter>);
  });
  await flush();
}

function unmount() {
  act(() => root.unmount());
  container.remove();
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  sessionStorage.clear();
  mocks.history.mockReset();
  mocks.send.mockReset();
  mocks.send.mockResolvedValue({ queued: false, turnId: 't1' });
  mocks.models.mockReset();
  mocks.models.mockResolvedValue({ providers: {} });
  resetBackendChoicesForTests();
});
afterEach(() => { if (container?.isConnected) unmount(); });

const continueButton = () => [...document.querySelectorAll('button')].find(b => b.textContent === 'Continue') as HTMLButtonElement | undefined;

describe("a Restart's continuation, before its first turn", () => {
  it('waits for the handoff, with nothing to send yet', async () => {
    mocks.history.mockResolvedValue(continuation());
    await render();
    expect(document.querySelector('.chat-bottom')?.textContent).toContain('Waiting for the handoff.');
    expect(document.querySelector('textarea.chat-input')).toBeNull();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("once it's written, its first turn is the owner's: Continue sends that as their message (Security Agent, #2339)", async () => {
    mocks.history.mockResolvedValue(continuation({ handoffFrom: { id: 'ho_abcdefgh12', at: '2026-11-24T12:00:00.000Z', body: '## Goal\nShip it.', held: true, from: { workstream: 'main' } } }));
    await render();
    expect(document.querySelector('.chat-handoff-ready')?.textContent).toContain('The handoff is ready.');
    // Nothing went on its own.
    expect(mocks.send).not.toHaveBeenCalled();
    await act(async () => { continueButton()!.click(); });
    await flush();
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0][1]).toBe('main-2');
    expect(mocks.send.mock.calls[0][2]).toBe('Continue the work from the handoff.');
  });

  it("a sharee waits for its owner to start it, with nothing to send (Devin, #2339)", async () => {
    mocks.history.mockResolvedValue(continuation({ handoffFrom: { id: 'ho_abcdefgh12', at: '2026-11-24T12:00:00.000Z', body: '## Goal\nShip it.', from: { workstream: 'main' } } }));
    await render({ ...project, role: 'collaborator' } as Project);
    expect(document.querySelector('.chat-bottom')?.textContent).toContain('Waiting for its owner.');
    expect(continueButton()).toBeUndefined();
    expect(document.querySelector('textarea.chat-input')).toBeNull();
  });

  it("a chat member never gets the owner's Claude sign-in card; the owner does", async () => {
    mocks.history.mockResolvedValue(continuation({ continues: undefined, workstream: 'main' }));
    const claude = { ...project, workflows: [{ id: 'wf1', type: 'agent', provider: 'claude-chat', server: '', projectId: 'p1', workstreamId: 'ws1' }] } as unknown as Project;
    await render({ ...claude, role: 'collaborator', chatMember: { memberId: 'm1', ownerId: 'u-owner', ownerName: 'Jo Avery', canApprove: false } } as Project, 'main');
    expect(document.querySelector('.test-login-card')).toBeNull();
    // And their composer says whose access their messages run on.
    expect(document.querySelector('.mpc-runs-as-note')?.textContent).toBe("Messages here run as Jo: Jo's box, GitHub and model spend.");
    unmount();
    await render(claude, 'main');
    expect(document.querySelector('.test-login-card')).not.toBeNull();
    expect(document.querySelector('.mpc-runs-as-note')).toBeNull();
  });

  it('after an agent restart forgot the handoff, offers to put it in the first message instead (Devin, #2339)', async () => {
    mocks.history.mockResolvedValue(continuation({ handoffFrom: { id: 'ho_abcdefgh12', at: '2026-11-24T12:00:00.000Z', body: '## Goal\nShip it.', held: false, from: { workstream: 'main' } } }));
    await render();
    expect(continueButton()).toBeUndefined();
    expect(document.querySelector('.chat-handoff-ready')?.textContent).toContain('The box no longer holds the handoff.');
    const put = [...document.querySelectorAll('button')].find(b => b.textContent === 'Put it in the message') as HTMLButtonElement;
    await act(async () => { put.click(); });
    expect((document.querySelector('textarea.chat-input') as HTMLTextAreaElement).value).toBe('Continue the work from the handoff.\n\n## Goal\nShip it.');
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('Continue reads the box first, and sends nothing if its agent forgot the handoff since (Bugbot, #2340)', async () => {
    const written = { id: 'ho_abcdefgh12', at: '2026-11-24T12:00:00.000Z', body: '## Goal\nShip it.', from: { workstream: 'main' } };
    mocks.history.mockResolvedValue(continuation({ handoffFrom: { ...written, held: true } }));
    await render();
    mocks.history.mockResolvedValue(continuation({ handoffFrom: { ...written, held: false } }));
    await act(async () => { continueButton()!.click(); });
    await flush();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(document.querySelector('.chat-handoff-ready')?.textContent).toContain('The box no longer holds the handoff.');
  });

  it('Continue sends nothing when it can\'t confirm the box holds the handoff (Bugbot, Devin, #2340)', async () => {
    const written = { id: 'ho_abcdefgh12', at: '2026-11-24T12:00:00.000Z', body: '## Goal\nShip it.', from: { workstream: 'main' } };
    mocks.history.mockResolvedValue(continuation({ handoffFrom: { ...written, held: true } }));
    await render();
    mocks.history.mockRejectedValueOnce(new Error('the box is away'));
    await act(async () => { continueButton()!.click(); });
    await flush();
    expect(mocks.send).not.toHaveBeenCalled();
    // A reply that doesn't say (an older box) sends nothing either: Continue is still offered, and pressed.
    mocks.history.mockResolvedValue(continuation({ handoffFrom: written }));
    await flush();
    expect(continueButton()).toBeDefined();
    const calls = mocks.history.mock.calls.length;
    await act(async () => { continueButton()!.click(); });
    expect(mocks.history.mock.calls.length).toBeGreaterThan(calls);
    await flush();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('Continue is busy while it checks, and leaves a draft typed meanwhile for the owner (Devin, Bugbot, #2340)', async () => {
    const written = { id: 'ho_abcdefgh12', at: '2026-11-24T12:00:00.000Z', body: '## Goal\nShip it.', held: true, from: { workstream: 'main' } };
    mocks.history.mockResolvedValue(continuation({ handoffFrom: written }));
    await render();
    let answer: (v: unknown) => void = () => {};
    mocks.history.mockImplementationOnce(() => new Promise(res => { answer = res; }));
    await act(async () => { continueButton()!.click(); });
    expect(continueButton()!.disabled).toBe(true);
    const input = document.querySelector('textarea.chat-input') as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Run the migration tests first');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { answer(continuation({ handoffFrom: written })); });
    await flush();
    expect(mocks.send).not.toHaveBeenCalled();
    expect((document.querySelector('textarea.chat-input') as HTMLTextAreaElement).value).toBe('Run the migration tests first');
  });

  it('offers no Continue when its handoff never came', async () => {
    mocks.history.mockResolvedValue(continuation({ handoffFrom: { id: 'ho_abcdefgh12', at: '2026-11-24T12:00:00.000Z', failed: true, from: { workstream: 'main' } } }));
    await render();
    expect(continueButton()).toBeUndefined();
    expect(document.querySelector('textarea.chat-input')).not.toBeNull();
  });
});

describe("a Restart's source", () => {
  const frame = (event: Record<string, unknown>, ws = 'main') => ({ projectId: 'p1', workstream: ws, chatKey: `p1--${ws}`, turnId: null, seq: null, event });
  const push = async (f: unknown) => { await act(async () => { for (const fn of mocks.frames) fn(f); }); await flush(); };

  it('stays handed off when a history read answers without it, after the box said so live (Bugbot, Devin, #2340)', async () => {
    mocks.frames.length = 0;
    mocks.reconnects.length = 0;
    const source = { chatKey: 'p1--main', workstream: 'main', sessionId: 's1', running: false, queued: 0, checkoutReady: true, entries: [], turns: [], model: 'sonnet', trust: { trusted: true, reason: 'trusted', mode: 'bypassPermissions' }, canTrust: true };
    mocks.history.mockResolvedValue(source);
    await render(project, 'main');
    await push(frame({ type: 'handed-off', id: 'ho_abcdefgh12', at: '2026-11-24T12:00:00.000Z', to: { workstream: 'main-2', workstreamId: 'ws2' } }));
    expect(document.querySelector('.chat-bottom')?.textContent).toContain('This session continues in main-2.');
    // A read that began before the box kept its record: no handedOff in it (the status socket reopened, say).
    const reads = mocks.history.mock.calls.length;
    // Its refetch waits a random moment (reconnectRefetchDelayMs): none here.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    await act(async () => { for (const fn of mocks.reconnects) fn(); });
    await act(async () => { await new Promise(res => setTimeout(res, 5)); });
    await flush();
    random.mockRestore();
    expect(mocks.history.mock.calls.length).toBeGreaterThan(reads);
    expect(document.querySelector('.chat-bottom')?.textContent).toContain('This session continues in main-2.');
  });
});

describe("a Restart's continuation, when its handoff is written", () => {
  it('leaves waiting as soon as the box says the handoff is ready (Bugbot, Devin, #2339)', async () => {
    mocks.frames.length = 0;
    mocks.history.mockResolvedValue(continuation());
    await render();
    expect(document.querySelector('.chat-bottom')?.textContent).toContain('Waiting for the handoff.');
    mocks.history.mockResolvedValue(continuation({ handoffFrom: { id: 'ho_abcdefgh12', at: '2026-11-24T12:00:00.000Z', body: '## Goal\nShip it.', held: true, from: { workstream: 'main' } } }));
    await act(async () => { for (const fn of mocks.frames) fn({ projectId: 'p1', workstream: 'main-2', chatKey: 'p1--ws2', turnId: null, seq: null, event: { type: 'handoff-ready', id: 'ho_abcdefgh12', at: '2026-11-24T12:00:00.000Z' } }); });
    await flush();
    expect(document.querySelector('.chat-handoff-ready')?.textContent).toContain('The handoff is ready.');
  });
});

