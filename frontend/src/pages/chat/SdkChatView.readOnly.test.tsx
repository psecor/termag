// @vitest-environment jsdom
// A read-only session in the view: the composer's Read-only chip on
// every read-only turn, and the transcript's line only where it starts or changes.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../types';

const mocks = vi.hoisted(() => ({
  history: vi.fn(),
  noBoxes: [] as unknown[],
  subs: [] as Array<(frame: unknown) => void>,
}));

vi.mock('../../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  chatApi: { history: mocks.history, send: vi.fn(), context: vi.fn(), reclaim: vi.fn(), interrupt: vi.fn(), openInTerminal: vi.fn(), trust: vi.fn() },
  activityApi: { heartbeat: () => Promise.resolve() },
  visitsApi: { record: () => Promise.resolve() },
  providersApi: {
    models: () => Promise.resolve({
      providers: { 'claude-chat': [{ id: 'fireworks', label: 'Fireworks', models: [{ id: 'accounts/fireworks/models/kimi-k3', label: 'Kimi K3' }] }] },
    }),
  },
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
  chatEvents: { subscribe: (fn: (frame: unknown) => void) => { mocks.subs.push(fn); return () => {}; }, subscribeReconnect: () => () => {} },
}));
vi.mock('../../chat/ClaudeLoginCard', () => ({ ClaudeLoginCard: () => null }));
vi.mock('../../launchpad/sprite', () => ({ ensureLaunchPadSprite: () => Promise.resolve() }));

// React Aria's popover reads a CSP nonce through CSS.escape, which jsdom lacks.
const css = globalThis as { CSS?: { escape?: (s: string) => string } };
css.CSS ??= {};
css.CSS.escape ??= (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, c => `\\${c}`);

import { SdkChatView } from './SdkChatView';
import { rememberReadOnly } from '../../chat/sdkChat';
import { forgetSnapshots } from '../../chat/chatSnapshot';

const project = {
  id: 'p1', name: 'web', instanceId: null, repoUrl: null, setupStatus: 'ready', setupError: null, role: 'owner', workflows: [], workstreams: [],
} as unknown as Project;

const history = () => ({
  chatKey: 'p1--main', workstream: 'main', sessionId: 's1', running: false, queued: 0, checkoutReady: true,
  entries: [], turns: [], model: 'sonnet', trust: { trusted: true, reason: 'trusted', mode: 'bypassPermissions' }, canTrust: true,
});
const PR = 'branch main was checked out from a pull request';

let root: Root;
let container: HTMLDivElement;
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
async function render() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(<MemoryRouter><SdkChatView project={project} workstream="main" /></MemoryRouter>); });
  await flush();
}
const push = async (f: unknown) => { await act(async () => { for (const s of mocks.subs) s(f); }); await flush(); };
/** One whole turn, as the box's frames bring it. */
async function turn(turnId: string, text: string, readOnly?: string) {
  await push({ projectId: 'p1', workstream: 'main', turnId, seq: 1, event: { type: 'turn-start', text, ...(readOnly ? { readOnly } : {}) } });
  await push({ projectId: 'p1', workstream: 'main', turnId, seq: 2, event: { type: 'turn-end', exitCode: 0 } });
}
const lines = () => [...document.querySelectorAll('.sdk-readonly')].map(l => l.textContent);
const chip = () => document.querySelector('.chat-status-row .chat-readonly-chip .chat-readonly-btn');

beforeEach(() => {
  forgetSnapshots();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  mocks.subs.length = 0;
  mocks.history.mockReset();
  mocks.history.mockResolvedValue(history());
  rememberReadOnly('p1|main', { readOnly: null, readOnlyBefore: undefined, cursor: { turnId: null, seq: 0 } });
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

describe('SdkChatView: a read-only session', () => {
  it('says so once in the transcript, and keeps a Read-only chip on the status line while its turns stay read-only', async () => {
    await render();
    expect(chip()).toBeNull();
    await turn('t1', 'one', PR);
    expect(lines()).toEqual(['Claude can only read from here, because branch main was checked out from a pull request.']);
    expect(chip()?.textContent).toBe('Read-only');
    // The same again: no second line, the chip stays.
    await turn('t2', 'two', PR);
    await turn('t3', 'three', PR);
    expect(lines()).toHaveLength(1);
    expect(chip()).not.toBeNull();
    // Its popover has the rest.
    await act(async () => { (chip() as HTMLElement).click(); });
    expect(document.querySelector('.chat-readonly-pop [role="dialog"]')?.textContent).toContain('That is on purpose for this checkout');
  });

  it('names the model a Fireworks chat runs, never Claude, in the line and the chip', async () => {
    mocks.history.mockResolvedValue({ ...history(), model: 'accounts/fireworks/models/kimi-k3', backend: 'fireworks' });
    await render();
    await turn('t1', 'one', PR);
    expect(lines()).toEqual(['Kimi can only read from here, because branch main was checked out from a pull request.']);
    await act(async () => { (chip() as HTMLElement).click(); });
    expect(document.querySelector('.chat-readonly-pop [role="dialog"]')?.textContent).toContain('Kimi has only Read, Grep and Glob this turn');
  });

  it("names the session's model, never an unsent pick of another (Cursor Bugbot, #2522)", async () => {
    localStorage.setItem('termag.chatModel.p1|main', 'sonnet');
    mocks.history.mockResolvedValue({ ...history(), model: 'accounts/fireworks/models/kimi-k3', backend: 'fireworks' });
    await render();
    await turn('t1', 'one', PR);
    expect(lines()).toEqual(['Kimi can only read from here, because branch main was checked out from a pull request.']);
  });

  it('drops the chip on a turn with full tools, and says it again when the turns go read-only once more', async () => {
    await render();
    await turn('t1', 'one', PR);
    await turn('t2', 'two');
    expect(chip()).toBeNull();
    await turn('t3', 'three', PR);
    expect(lines()).toHaveLength(2);
    expect(chip()).not.toBeNull();
  });

  it('opened again in the tab, shows the chip at once and says nothing new for a turn read-only as before', async () => {
    rememberReadOnly('p1|main', { readOnly: { reason: PR }, readOnlyBefore: undefined, cursor: { turnId: 't0', seq: 2 } });
    await render();
    expect(chip()).not.toBeNull();
    await turn('t1', 'one', PR);
    expect(lines()).toEqual([]);
    expect(chip()).not.toBeNull();
  });

  it('opened again during its first read-only turn, still says it (Devin, #1912)', async () => {
    // The tab saw t1 start read-only, the first such turn; the box replays t1, still running.
    rememberReadOnly('p1|main', { readOnly: { reason: PR }, readOnlyBefore: undefined, cursor: { turnId: 't1', seq: 1 } });
    mocks.history.mockResolvedValue({
      ...history(), running: true,
      turn: { turnId: 't1', events: [{ seq: 1, event: { type: 'turn-start', text: 'one', readOnly: PR } }] },
    });
    await render();
    expect(lines()).toHaveLength(1);
    expect(chip()).not.toBeNull();
  });
});
