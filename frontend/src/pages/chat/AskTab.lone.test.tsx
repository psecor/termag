// @vitest-environment jsdom
// An ask the chat's view has no row for: its `termag ask` call is pages back, or it was
// sent from the session's pane. Under chat-agents-panel-enabled its tab, opened from the Agents tab, reads the
// thread on its own rather than saying it is gone.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ history: vi.fn(), earlier: vi.fn(), toolResult: vi.fn(), asks: vi.fn(), send: vi.fn() }));
vi.mock('../../services/api', () => ({ chatApi: api }));
const flagsOn = vi.hoisted(() => new Set<string>());
vi.mock('../../flags', async importOriginal => ({
  ...(await importOriginal<typeof import('../../flags')>()),
  useFlag: (key: string, fallback: boolean) => (flagsOn.has(key) ? true : fallback),
}));
const listed = vi.hoisted(() => ({ projects: [] as unknown[], loaded: true }));
vi.mock('../../contexts/ProjectContext', async importOriginal => {
  const real = await importOriginal<typeof import('../../contexts/ProjectContext')>();
  return { ...real, useProjects: () => ({ ...real.useProjects(), projects: listed.projects, projectsLoaded: listed.loaded }) };
});

import { ASK_TAB_POLL_MS, AskTab, askModelLabel, askServingLabel } from './AskTab';
import { askDraftKey, askSends } from './AskComposer';
import { askStore, askTabId } from '../../chat/askStore';
import type { AskView } from '../../chat/asks';

const T1 = 'cmvtr5x6r0i0lafsfuclk9ed5';
const chat = 'p2|main';
const project = {
  id: 'p2', name: 'titanic-research', workstreams: [{ id: 'w1', name: 'main' }],
  workflows: [{ id: 'f1', type: 'agent', workstreamId: 'w1', provider: 'claude-chat' }],
} as never;
const thread = (status: string) => ({
  id: T1, title: 'Audit the flag reads', target: 'box-1/sample', chat: { projectId: 'p1', workstream: `ask-${T1}` }, prs: [],
  createdAt: new Date(Date.now() - 60_000).toISOString(),
  messages: [{
    id: 'm1', hop: 1, status, queued: false, error: null, reply: { status: 'none' }, notice: { status: 'none' }, supersededBy: null,
    publish: null, createdAt: new Date(Date.now() - 60_000).toISOString(), startedAt: null, completedAt: status === 'completed' ? new Date().toISOString() : null,
  }],
});

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div');
  root = createRoot(host);
  vi.clearAllMocks();
  flagsOn.clear();
  // The ask chat's project (p1) is listed, with no row for its chat yet.
  listed.projects = [{ id: 'p1', archived: false, workstreams: [] }];
  listed.loaded = true;
  api.history.mockResolvedValue({ entries: [], sessionId: null });
  api.earlier.mockResolvedValue({ entries: [], done: true });
  api.toolResult.mockResolvedValue({ found: false });
  // The chat's view is in, and has no row for the ask.
  askStore.publish(chat, new Map());
});
afterEach(() => { act(() => root.unmount()); askStore.publish(chat, null); });

const render = async () => {
  await act(async () => {
    root.render(<MemoryRouter><AskTab project={project} workstream="main" agent={{ chat, id: askTabId(T1), title: 'Audit the flag reads' }} /></MemoryRouter>);
  });
};

describe('an ask with no row in its chat', () => {
  it('is read on its own with chat-agents-panel-enabled, and its tab shows it', async () => {
    flagsOn.add('chat-agents-panel-enabled');
    api.asks.mockResolvedValue({ threads: [thread('completed')] });
    await render();
    expect(api.asks).toHaveBeenCalledWith('p2', 'main', [T1]);
    expect(host.querySelector('.agent-panel-title')?.textContent).toBe('Audit the flag reads');
    expect(api.history).toHaveBeenCalledWith('p1', `ask-${T1}`);
  });

  it('says it is no longer in the session when the session never sent it', async () => {
    flagsOn.add('chat-agents-panel-enabled');
    api.asks.mockResolvedValue({ threads: [] });
    await render();
    expect(host.textContent).toContain('This ask is no longer in the session.');
  });

  it('is not read with the flag off, as before', async () => {
    await render();
    expect(api.asks).not.toHaveBeenCalled();
    expect(host.textContent).toContain('This ask is no longer in the session.');
  });

  it('stops at a 404 (asks off for this person) rather than loading forever', async () => {
    vi.useFakeTimers();
    try {
      flagsOn.add('chat-agents-panel-enabled');
      api.asks.mockRejectedValue({ response: { status: 404, data: { code: 'subagents-off' } } });
      await render();
      expect(host.textContent).toContain('This ask is no longer in the session.');
      await act(async () => { await vi.advanceTimersByTimeAsync(ASK_TAB_POLL_MS * 3); });
      expect(api.asks).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads a finished ask again while its finish notice is due', async () => {
    vi.useFakeTimers();
    try {
      flagsOn.add('chat-agents-panel-enabled');
      const due = thread('completed');
      due.messages[0].notice = 'due' as never;
      const sent = thread('completed');
      sent.messages[0].notice = 'sent' as never;
      api.asks.mockResolvedValueOnce({ threads: [due] }).mockResolvedValue({ threads: [sent] });
      await render();
      await act(async () => { await vi.advanceTimersByTimeAsync(ASK_TAB_POLL_MS); });
      expect(api.asks).toHaveBeenCalledTimes(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(ASK_TAB_POLL_MS * 3); });
      expect(api.asks).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

// A message sent from the tab (AskComposer) runs a turn in the ask's chat that no ask records.
describe("a turn the tab's message started", () => {
  const done: AskView = {
    thread: T1, title: 'Audit the flag reads', target: 'box-1/sample', chat: { projectId: 'p1', workstream: `ask-${T1}` },
    state: 'done', turns: 1, error: null, startedAt: new Date(Date.now() - 60_000).toISOString(), completedAt: new Date().toISOString(),
    waiting: 'nobody', noWait: true, reply: 'stored', notice: 'none', prs: [], known: true,
  };
  const says = (t: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: t }] } });
  const asks = (t: string) => ({ type: 'user', message: { role: 'user', content: t } });
  const withRow = async () => {
    askStore.publish(chat, new Map([[T1, done]]));
    await render();
  };

  it("doesn't take the follow-up's words as the ask's answer, with the flag on", async () => {
    flagsOn.add('chat-agents-panel-enabled');
    api.history.mockResolvedValue({ sessionId: 's1', entries: [asks('Audit the flag reads.'), says('Three reads.'), asks('Try the other branch.'), says('Two there.')] });
    await withRow();
    expect(host.querySelector('.agent-result')).toBeNull();
    expect(host.textContent).toContain('Two there.');
  });

  it('offers Keep as a session for an ask whose chat the sidebar has no row for yet', async () => {
    flagsOn.add('chat-agents-panel-enabled');
    api.history.mockResolvedValue({ sessionId: 's1', entries: [asks('Audit the flag reads.'), says('Three reads.')] });
    await withRow();
    expect([...host.querySelectorAll('button')].map(b => b.textContent)).toContain('Keep as a session');
  });

  it("offers no Keep for an ask whose chat's project is archived", async () => {
    flagsOn.add('chat-agents-panel-enabled');
    // The projects list leaves an archived project out; an archived chat is listed, archived.
    listed.projects = [];
    api.history.mockResolvedValue({ sessionId: 's1', entries: [asks('Audit the flag reads.'), says('Three reads.')] });
    await withRow();
    const buttons = () => [...host.querySelectorAll('button')].map(b => b.textContent);
    expect(buttons()).not.toContain('Keep as a session');
    listed.projects = [{ id: 'p1', archived: false, workstreams: [{ name: `ask-${T1}`, archived: true }] }];
    await render();
    expect(buttons()).not.toContain('Keep as a session');
  });

  it("still lifts the ask's own last words as its answer", async () => {
    flagsOn.add('chat-agents-panel-enabled');
    api.history.mockResolvedValue({ sessionId: 's1', entries: [asks('Audit the flag reads.'), says('Three reads.')] });
    await withRow();
    expect(host.querySelector('.agent-result')?.textContent).toContain('Three reads.');
  });

  it('reads on while a turn runs or a message waits, with the flag on', async () => {
    vi.useFakeTimers();
    try {
      flagsOn.add('chat-agents-panel-enabled');
      // The box counts a message to an ask chat in `queued`, and leaves it out of `waiting` (chat-runner.js waitingMessages).
      api.history
        .mockResolvedValueOnce({ sessionId: 's1', entries: [asks('Audit the flag reads.')], running: false, queued: 1, waiting: [] })
        .mockResolvedValueOnce({ sessionId: 's1', entries: [asks('Audit the flag reads.')], running: true })
        .mockResolvedValue({ sessionId: 's1', entries: [asks('Audit the flag reads.')], running: false });
      await withRow();
      await act(async () => { await vi.advanceTimersByTimeAsync(ASK_TAB_POLL_MS * 5); });
      expect(api.history).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats a turn the box says runs as live after the ask ended, though no turn event says so yet", async () => {
    flagsOn.add('chat-agents-panel-enabled');
    // The tab's message started a turn the history has no entry for yet: by the turns alone, the ask's words are its
    // answer.
    api.history.mockResolvedValue({ sessionId: 's1', entries: [asks('Audit the flag reads.'), says('Three reads.')], running: true });
    await withRow();
    // The composer queues behind it, and the ask's last words are no answer while that turn runs.
    expect(host.querySelector('textarea')?.getAttribute('placeholder')).toContain('working');
    expect(host.querySelector('.agent-result')).toBeNull();
    // And the header says Working, not the ask's Done.
    const pill = host.querySelector('.agent-panel-head .agent-pill');
    expect(pill?.textContent).toBe('Working');
    expect(pill?.getAttribute('data-status')).toBe('running');
  });

  it("says the ask's own state in the header once no turn runs", async () => {
    flagsOn.add('chat-agents-panel-enabled');
    api.history.mockResolvedValue({ sessionId: 's1', entries: [asks('Audit the flag reads.'), says('Three reads.')], running: false });
    await withRow();
    const pill = host.querySelector('.agent-panel-head .agent-pill');
    expect(pill?.textContent).toBe('Done');
    expect(pill?.getAttribute('data-status')).toBe('done');
  });

  it("lifts a later --thread follow-up's answer after a tab message, by when each turn started", async () => {
    flagsOn.add('chat-agents-panel-enabled');
    const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
    const asksAt = (t: string, at: string) => ({ ...asks(t), timestamp: at });
    // The first ask, a message from the tab, then a `termag ask --thread` follow-up that has completed: two messages, three turns.
    api.history.mockResolvedValue({ sessionId: 's1', entries: [
      asksAt('Audit the flag reads.', ago(120)), says('Three reads.'),
      asksAt('Try the other branch.', ago(90)), says('Two there.'),
      asksAt('And on main?', ago(30)), says('One on main.'),
    ] });
    // The orchestrator records the follow-up started once the box has taken its turn.
    askStore.publish(chat, new Map([[T1, { ...done, turns: 2, startedAt: ago(29), completedAt: ago(0) }]]));
    await render();
    expect(host.querySelector('.agent-result')?.textContent).toContain('One on main.');
  });

  it("takes no answer from a tab message's turn that started seconds before the ask was recorded complete", async () => {
    flagsOn.add('chat-agents-panel-enabled');
    const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
    const asksAt = (t: string, at: string) => ({ ...asks(t), timestamp: at });
    // The ask's turn ended and the tab's queued message started 8s ago; the orchestrator recorded the ask complete
    // only after publishing its run (askService.ts finishRun), just now.
    api.history.mockResolvedValue({ sessionId: 's1', entries: [
      asksAt('Audit the flag reads.', ago(60)), says('Three reads.'), asksAt('Try the other branch.', ago(8)), says('Two there.'),
    ] });
    askStore.publish(chat, new Map([[T1, { ...done, startedAt: ago(59), completedAt: ago(0) }]]));
    await render();
    expect(host.querySelector('.agent-result')).toBeNull();
    expect(host.textContent).toContain('Two there.');
  });

  it("takes no answer from a tab message queued behind an ask that finished in a few seconds", async () => {
    flagsOn.add('chat-agents-panel-enabled');
    const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
    const asksAt = (t: string, at: string) => ({ ...asks(t), timestamp: at });
    // A short ask: its turn took 3s, and the tab's message queued behind it started as it ended.
    api.history.mockResolvedValue({ sessionId: 's1', entries: [
      asksAt('Audit the flag reads.', ago(10)), says('Three reads.'), asksAt('Try the other branch.', ago(7)), says('Two there.'),
    ] });
    askStore.publish(chat, new Map([[T1, { ...done, startedAt: ago(10), completedAt: ago(6) }]]));
    await render();
    expect(host.querySelector('.agent-result')).toBeNull();
    expect(host.textContent).toContain('Two there.');
  });

  it("lifts the answer of an ask whose turn started long after it was recorded started (its checkout was prepared first)", async () => {
    flagsOn.add('chat-agents-panel-enabled');
    const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
    const asksAt = (t: string, at: string) => ({ ...asks(t), timestamp: at });
    // The box took the job 60s ago, then cloned for 20s before it typed the brief.
    api.history.mockResolvedValue({ sessionId: 's1', entries: [asksAt('Audit the flag reads.', ago(40)), says('Three reads.')] });
    askStore.publish(chat, new Map([[T1, { ...done, startedAt: ago(60), completedAt: ago(0) }]]));
    await render();
    expect(host.querySelector('.agent-result')?.textContent).toContain('Three reads.');
  });

  it("lifts the answer of a follow-up steered into a turn that began before it", async () => {
    flagsOn.add('chat-agents-panel-enabled');
    const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
    const asksAt = (t: string, at: string) => ({ ...asks(t), timestamp: at });
    // The first message's turn ran on; `termag ask --thread` steered the follow-up into it (no turn of its own).
    api.history.mockResolvedValue({ sessionId: 's1', entries: [
      asksAt('Audit the flag reads.', ago(60)), says('Reading.'), { ...asksAt('And the writes?', ago(20)), queued: true }, says('Two writes.'),
    ] });
    askStore.publish(chat, new Map([[T1, { ...done, turns: 2, startedAt: ago(20), completedAt: ago(0) }]]));
    await render();
    expect(host.querySelector('.agent-result')?.textContent).toContain('Two writes.');
  });

  it("takes no answer from a tab message's turn in a fresh session once the ask's transcript was cleaned up", async () => {
    flagsOn.add('chat-agents-panel-enabled');
    const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
    const asksAt = (t: string, at: string) => ({ ...asks(t), timestamp: at });
    // The ask ended an hour ago; the tab's message started a new session, which holds only its own turn.
    api.history.mockResolvedValue({ sessionId: 's2', entries: [asksAt('Still there?', ago(30)), says('Yes.')] });
    askStore.publish(chat, new Map([[T1, { ...done, startedAt: ago(3700), completedAt: ago(3600) }]]));
    await render();
    expect(host.querySelector('.agent-result')).toBeNull();
    expect(host.textContent).toContain('Yes.');
  });

  it("reads on after a send in a tab that was shut and opened again", async () => {
    vi.useFakeTimers();
    const key = askDraftKey({ projectId: 'p1', workstream: `ask-${T1}` });
    try {
      flagsOn.add('chat-agents-panel-enabled');
      api.history.mockResolvedValue({ sessionId: 's1', entries: [asks('Audit the flag reads.'), says('Three reads.')], running: false });
      api.send.mockResolvedValue({ queued: false });
      await withRow();
      const box = host.querySelector('textarea')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'And on main?');
        box.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent === 'Send')!.click(); });
      // The tab is shut and opened again: the new mount still reads the chat until the send's turn has had time to start.
      act(() => root.unmount());
      root = createRoot(host);
      await render();
      const before = api.history.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(ASK_TAB_POLL_MS); });
      expect(api.history.mock.calls.length).toBeGreaterThan(before);
    } finally {
      vi.useRealTimers();
      askSends.settle(key, 0, Infinity);
    }
  });

  it("keeps the earlier pages the poll after a send read, not ones a read the send cancelled brings late", async () => {
    vi.useFakeTimers();
    const key = askDraftKey({ projectId: 'p1', workstream: `ask-${T1}` });
    try {
      flagsOn.add('chat-agents-panel-enabled');
      const at = (uuid: string, e: object) => ({ ...e, uuid });
      api.history.mockResolvedValue({ sessionId: 's1', entries: [at('b', asks('Try the other branch.')), at('c', says('Two there.'))], more: true, running: false });
      // The first read's page before them is slow; the read the send starts gets its own at once.
      let late: (v: unknown) => void = () => {};
      api.earlier
        .mockImplementationOnce(() => new Promise(res => { late = res; }))
        .mockResolvedValue({ entries: [at('a', asks('Audit the flag reads.')), at('a2', says('Three reads.'))], done: true });
      api.send.mockResolvedValue({ queued: false });
      await withRow();
      const box = host.querySelector('textarea')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'And on main?');
        box.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent === 'Send')!.click(); });
      expect(host.textContent).toContain('Audit the flag reads.');
      // The cancelled read's page comes in now, and the next poll carries what is kept.
      await act(async () => { late({ entries: [at('x', asks('A stale brief.'))], done: true }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(ASK_TAB_POLL_MS); });
      expect(api.history).toHaveBeenCalledTimes(3);
      expect(host.textContent).toContain('Audit the flag reads.');
      expect(host.textContent).not.toContain('A stale brief.');
    } finally {
      vi.useRealTimers();
      askSends.settle(key, 0, Infinity);
    }
  });

  it("takes no answer from a tab message's turn that started as the ask completed", async () => {
    flagsOn.add('chat-agents-panel-enabled');
    const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
    const asksAt = (t: string, at: string) => ({ ...asks(t), timestamp: at });
    // Queued behind the ask's turn, the tab's message started as it ended.
    api.history.mockResolvedValue({ sessionId: 's1', entries: [
      asksAt('Audit the flag reads.', ago(60)), says('Three reads.'), asksAt('Try the other branch.', ago(10)), says('Two there.'),
    ] });
    askStore.publish(chat, new Map([[T1, { ...done, completedAt: ago(10) }]]));
    await render();
    expect(host.querySelector('.agent-result')).toBeNull();
    expect(host.textContent).toContain('Two there.');
  });

  it("shows a message the tab queued behind a turn until that message's turn starts", async () => {
    vi.useFakeTimers();
    const key = askDraftKey({ projectId: 'p1', workstream: `ask-${T1}` });
    try {
      flagsOn.add('chat-agents-panel-enabled');
      api.history
        .mockResolvedValueOnce({ sessionId: 's1', entries: [asks('Audit the flag reads.')], running: true, queued: 0 })
        // Read again at once after the send (its wake), and on the next poll: the box holds it.
        .mockResolvedValueOnce({ sessionId: 's1', entries: [asks('Audit the flag reads.')], running: true, queued: 1 })
        .mockResolvedValueOnce({ sessionId: 's1', entries: [asks('Audit the flag reads.')], running: true, queued: 1 })
        .mockResolvedValue({ sessionId: 's1', entries: [asks('Audit the flag reads.'), says('Three reads.'), asks('Try the other branch.')], running: true, queued: 0 });
      api.send.mockResolvedValue({ queued: true });
      await withRow();
      const box = host.querySelector('textarea')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'Try the other branch.');
        box.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent === 'Send')!.click(); });
      // Not in the transcript yet, nor in the history's `waiting`: the tab shows it as queued itself.
      expect(host.querySelector('[data-pending] .sdk-user-note')?.textContent).toBe('queued · sent after this turn');
      expect(host.textContent).toContain('Queued: it runs once the turn ends.');
      // The box still holds it.
      await act(async () => { await vi.advanceTimersByTimeAsync(ASK_TAB_POLL_MS); });
      expect(host.querySelector('[data-pending]')).not.toBeNull();
      // Its turn started: it is the transcript's now, and nothing says Queued.
      await act(async () => { await vi.advanceTimersByTimeAsync(ASK_TAB_POLL_MS); });
      expect(host.querySelector('[data-pending]')).toBeNull();
      expect(host.textContent).not.toContain('Queued');
      expect(host.textContent).toContain('Try the other branch.');
    } finally {
      vi.useRealTimers();
      askSends.settle(key, 0, Infinity);
    }
  });

  it("reads a finished ask's chat once with the flag off, however its turn runs, as before", async () => {
    vi.useFakeTimers();
    try {
      api.history.mockResolvedValue({ sessionId: 's1', entries: [asks('Audit the flag reads.')], running: true, waiting: [{ text: 'next' }] });
      await withRow();
      await act(async () => { await vi.advanceTimersByTimeAsync(ASK_TAB_POLL_MS * 3); });
      expect(api.history).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

// The tab's header says which model the ask's chat runs (its history's `model` and `backend`).
describe("the ask's model on its tab", () => {
  const done: AskView = {
    thread: T1, title: 'Audit the flag reads', target: 'box-1/sample', chat: { projectId: 'p1', workstream: `ask-${T1}` },
    state: 'done', turns: 1, error: null, startedAt: new Date(Date.now() - 60_000).toISOString(), completedAt: new Date().toISOString(),
    waiting: 'nobody', noWait: true, reply: 'stored', notice: 'none', prs: [], known: true,
  };
  const meta = () => [...host.querySelectorAll('.agent-panel-meta')].map(m => m.textContent).join(' ');

  it('names the tier the history said, after who asked', async () => {
    flagsOn.add('chat-agents-panel-enabled');
    askStore.publish(chat, new Map([[T1, done]]));
    api.history.mockResolvedValue({ sessionId: 's1', entries: [], model: 'sonnet' });
    await render();
    expect(meta()).toContain('runs on Sonnet 5.5');
  });

  it('names a Fireworks model and the Auto router', async () => {
    expect(askModelLabel('fireworks:accounts/fw/models/kimi-k4')).toBe('kimi-k4');
    expect(askModelLabel('fireworks:auto')).toBe('Fireworks Auto');
    expect(askModelLabel('codex:gpt-6.2-sol')).toBe('gpt-6.2-sol');
    flagsOn.add('chat-agents-panel-enabled');
    askStore.publish(chat, new Map([[T1, done]]));
    api.history.mockResolvedValue({ sessionId: 's1', entries: [], model: 'auto', backend: 'fireworks' });
    await render();
    expect(meta()).toContain('runs on Fireworks Auto');
  });

  it("says 'unknown model' while the history names no model, as for an older backend", async () => {
    flagsOn.add('chat-agents-panel-enabled');
    askStore.publish(chat, new Map([[T1, done]]));
    api.history.mockResolvedValue({ sessionId: 's1', entries: [] });
    await render();
    expect(meta()).toContain('runs on an unknown model');
  });
});

// The tab's model word where the history can't say it, and the model a Fireworks Auto turn ran on.
describe("the ask's model: fallback and Auto", () => {
  const done: AskView = {
    thread: T1, title: 'Audit the flag reads', target: 'box-1/sample', chat: { projectId: 'p1', workstream: `ask-${T1}` },
    state: 'done', turns: 1, error: null, startedAt: new Date(Date.now() - 60_000).toISOString(), completedAt: new Date().toISOString(),
    waiting: 'nobody', noWait: true, reply: 'stored', notice: 'none', prs: [], known: true,
  };
  const meta = () => [...host.querySelectorAll('.agent-panel-meta')].map(m => m.textContent).join(' ');

  it("names no model the history didn't say, not even the chat's workflow's", async () => {
    flagsOn.add('chat-agents-panel-enabled');
    listed.projects = [{
      id: 'p1', archived: false,
      workstreams: [{ id: 'w-ask', name: `ask-${T1}`, archived: false }],
      workflows: [{ id: 'f1', type: 'agent', workstreamId: 'w-ask', provider: 'claude-chat', backend: null, model: 'opus' }],
    }] as never;
    askStore.publish(chat, new Map([[T1, done]]));
    api.history.mockResolvedValue({ sessionId: 's1', entries: [] });
    await render();
    expect(meta()).toContain('runs on an unknown model');
    expect(meta()).not.toContain('Opus');
  });

  it('says nothing while no read has come back yet', async () => {
    flagsOn.add('chat-agents-panel-enabled');
    askStore.publish(chat, new Map([[T1, done]]));
    api.history.mockReturnValue(new Promise(() => {}));
    await render();
    expect(meta()).not.toContain('runs on');
  });

  it('says nothing when the read fails', async () => {
    flagsOn.add('chat-agents-panel-enabled');
    askStore.publish(chat, new Map([[T1, done]]));
    api.history.mockRejectedValue(new Error('down'));
    await render();
    expect(meta()).not.toContain('runs on');
  });

  it('keeps a model a read learned when a later read fails', async () => {
    vi.useFakeTimers();
    try {
      flagsOn.add('chat-agents-panel-enabled');
      askStore.publish(chat, new Map([[T1, { ...done, state: 'working' }]]));
      api.history
        .mockResolvedValueOnce({ sessionId: 's1', entries: [], model: 'sonnet' })
        .mockRejectedValue(new Error('down'));
      await render();
      expect(meta()).toContain('runs on Sonnet 5.5');
      await act(async () => { await vi.advanceTimersByTimeAsync(ASK_TAB_POLL_MS * 2); });
      expect(meta()).toContain('runs on Sonnet 5.5');
    } finally {
      vi.useRealTimers();
    }
  });

  it('says a turn model as people say it, bare or full id', () => {
    expect(askServingLabel('glm-5p3-flash')).toBe('glm-5p3-flash');
    expect(askServingLabel('accounts/fireworks/models/glm-5p3-flash')).toBe('glm-5p3-flash');
    // A router alias, bare or as its resource id, is the router rather than a pick (vadim-korolik's review on #2750).
    expect(askServingLabel('auto-us')).toBeNull();
    expect(askServingLabel('accounts/fireworks/routers/auto-us')).toBeNull();
  });

  it("an Auto chat's tab names the newest real pick, skipping a record that only echoed a router alias", async () => {
    flagsOn.add('chat-agents-panel-enabled');
    askStore.publish(chat, new Map([[T1, done]]));
    api.history.mockResolvedValue({
      sessionId: 's1', entries: [], model: 'auto', backend: 'fireworks',
      turns: [
        { turnId: 't0', prompt: 'p', costUsd: 0, durationMs: 1, model: 'glm-5p3-flash' },
        { turnId: 't1', prompt: 'p', costUsd: 0, durationMs: 1, model: 'accounts/fireworks/routers/auto-us' },
      ],
    });
    await render();
    expect(meta()).toContain('runs on Fireworks Auto (glm-5p3-flash)');
  });

  it("an Auto chat's tab names the model its newest turn ran on", async () => {
    flagsOn.add('chat-agents-panel-enabled');
    askStore.publish(chat, new Map([[T1, done]]));
    api.history.mockResolvedValue({
      sessionId: 's1', entries: [], model: 'auto', backend: 'fireworks',
      turns: [{ turnId: 't1', prompt: 'p', costUsd: 0, durationMs: 1, model: 'accounts/fireworks/models/glm-5p3-flash' }],
    });
    await render();
    expect(meta()).toContain('runs on Fireworks Auto (glm-5p3-flash)');
  });

  it("a non-Auto chat's tab names no turn's model", async () => {
    flagsOn.add('chat-agents-panel-enabled');
    askStore.publish(chat, new Map([[T1, done]]));
    api.history.mockResolvedValue({
      sessionId: 's1', entries: [], model: 'sonnet',
      turns: [{ turnId: 't1', prompt: 'p', costUsd: 0, durationMs: 1, model: 'claude-sonnet-5-5' }],
    });
    await render();
    expect(meta()).toContain('runs on Sonnet 5.5');
    expect(meta()).not.toContain('claude-sonnet');
  });

  it("an Auto chat whose turns name no model yet just says Fireworks Auto", async () => {
    flagsOn.add('chat-agents-panel-enabled');
    askStore.publish(chat, new Map([[T1, done]]));
    api.history.mockResolvedValue({ sessionId: 's1', entries: [], model: 'auto', backend: 'fireworks' });
    await render();
    expect(meta()).toContain('runs on Fireworks Auto');
    expect(meta()).not.toContain('(');
  });

  it("a working Auto chat names no turn's model: the turn in flight has no record yet", async () => {
    vi.useFakeTimers();
    try {
      flagsOn.add('chat-agents-panel-enabled');
      askStore.publish(chat, new Map([[T1, { ...done, state: 'working' }]]));
      api.history.mockResolvedValue({
        sessionId: 's1', entries: [], model: 'auto', backend: 'fireworks', running: true,
        turns: [{ turnId: 't0', prompt: 'p', costUsd: 0, durationMs: 1, model: 'accounts/fireworks/models/glm-5p3-flash' }],
      });
      await render();
      expect(meta()).toContain('runs on Fireworks Auto');
      expect(meta()).not.toContain('glm-5p3-flash');
    } finally {
      vi.useRealTimers();
    }
  });
});
