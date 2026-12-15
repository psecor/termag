// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatItem } from '../../chat/sdkChat';
import type { AskView } from '../../chat/asks';

const api = vi.hoisted(() => ({ history: vi.fn(), earlier: vi.fn(), toolResult: vi.fn() }));
vi.mock('../../services/api', () => ({ chatApi: { history: api.history, earlier: api.earlier, toolResult: api.toolResult } }));

import { ASK_TAB_POLL_MS, AskTab, askTurns, waitingNote } from './AskTab';
import { askStore, askTabId } from '../../chat/askStore';
import { subagentStore } from '../../chat/subagentStore';

const T1 = 'cmvtr5x6r0i0lafsfuclk9ed5';
const chat = 'p2|main';
const projectOf = (provider: string) => ({
  id: 'p2', name: 'titanic-research', workstreams: [{ id: 'w1', name: 'main' }],
  workflows: [{ id: 'f1', type: 'agent', workstreamId: 'w1', provider }],
}) as never;
const project = projectOf('claude-chat');

const view = (over: Partial<AskView> = {}): AskView => ({
  thread: T1, title: 'Titanic wreck: discovery', target: 'box-1/sample', chat: { projectId: 'p1', workstream: `ask-${T1}` },
  state: 'working', turns: 1, error: null, startedAt: new Date(Date.now() - 30_000).toISOString(), completedAt: null,
  waiting: 'nobody', noWait: true, reply: 'pending', notice: 'none', prs: [], known: true, ...over,
});

const user = (text: string, key: string): ChatItem => ({ kind: 'user', key, text });
const text = (t: string, key: string): ChatItem => ({ kind: 'text', key, text: t, streaming: false });

describe('askTurns', () => {
  const items = [user('Research the discovery.', 'u1'), text('Searching first.', 't1'), text('Found 1 Sep 1985.', 't2'), user('Add who found it.', 'u2'), text('Ballard and Michel.', 't3')];
  it('splits the ask\'s chat into turns at each message that started one, and takes a finished ask\'s last words as its answer', () => {
    const { turns, answer } = askTurns(items, true);
    expect(turns.map(t => [t.brief, t.items.map(i => i.key)])).toEqual([['Research the discovery.', ['t1', 't2']], ['Add who found it.', []]]);
    expect(answer).toBe('Ballard and Michel.');
  });
  it('has no answer while the ask is going', () => {
    expect(askTurns(items, false).answer).toBeNull();
  });
});

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div');
  root = createRoot(host);
  vi.clearAllMocks();
  api.history.mockResolvedValue({ entries: [], sessionId: null });
  api.earlier.mockResolvedValue({ entries: [], done: true });
  api.toolResult.mockResolvedValue({ found: false });
});
afterEach(() => { act(() => root.unmount()); askStore.publish(chat, null); });

const render = async (v: AskView, p = project) => {
  askStore.publish(chat, new Map([[v.thread, v]]));
  await act(async () => {
    root.render(<MemoryRouter><AskTab project={p} workstream="main" agent={{ chat, id: askTabId(v.thread), title: v.title }} /></MemoryRouter>);
  });
};

describe('the ask tab', () => {
  it('says plainly that Claude isn\'t waiting for a --no-wait ask, and reads the ask\'s own session', async () => {
    await render(view());
    expect(host.querySelector('.agent-panel-title')?.textContent).toBe('Titanic wreck: discovery');
    expect(host.querySelector('.ask-waiting-note')?.textContent).toContain('Claude isn’t waiting for a reply.');
    expect(host.querySelector('.ask-waiting-note')?.textContent).toContain('--no-wait');
    expect(api.history).toHaveBeenCalledWith('p1', `ask-${T1}`);
    // The chat's row says its tab is on screen.
    expect(subagentStore.shown(chat)).toBe(askTabId(T1));
  });

  it('shows the brief and, once it is done, the answer and that it wasn\'t sent back', async () => {
    api.history.mockResolvedValue({
      sessionId: 's1',
      entries: [
        { type: 'user', message: { role: 'user', content: 'Research how the wreck was found.' } },
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Found on 1 September 1985 by Ballard and Michel.' }] } },
      ],
    });
    await render(view({ state: 'done', completedAt: new Date().toISOString(), reply: 'dropped' }));
    expect(host.querySelector('.agent-brief-text')?.textContent).toBe('Research how the wreck was found.');
    expect(host.querySelector('.agent-result')?.textContent).toContain('Found on 1 September 1985');
    expect(host.querySelector('.ask-waiting-note')?.textContent).toContain('Not sent back to Claude.');
  });

  it('shows the note\'s command as code', async () => {
    await render(view({ state: 'done', completedAt: new Date().toISOString(), reply: 'stored' }));
    expect(host.querySelector('.ask-waiting-note code')?.textContent).toBe('termag ask --reply');
  });

  it('names the chat\'s own agent: who asked, whose brief, and who is waiting', async () => {
    api.history.mockResolvedValue({ sessionId: 's1', entries: [{ type: 'user', message: { role: 'user', content: 'Research how the wreck was found.' } }] });
    await render(view({ notice: 'due' }), projectOf('codex'));
    expect(host.textContent).toContain('Asked by Codex');
    expect(host.querySelector('.agent-brief-head')?.textContent).toContain('Codex’s brief');
    expect(host.querySelector('.ask-waiting-note')?.textContent).toBe('Completion notice scheduled. Codex sent it with --no-wait and carried on. '
      + 'Termag will try to send a notice when the ask finishes.');
    expect(host.textContent).not.toContain('Claude');
  });

  it('says the agent where the chat\'s provider is unknown', async () => {
    await render(view(), { id: 'p2', name: 'titanic-research', workstreams: [], workflows: [] } as never);
    expect(host.textContent).toContain('Asked by the agent');
    expect(host.querySelector('.ask-waiting-note strong')?.textContent).toBe('The agent isn’t waiting for a reply.');
  });

  it('says Claude is waiting while a call waits for it', async () => {
    await render(view({ waiting: 'agent', noWait: false }));
    expect(host.querySelector('.ask-waiting-note')?.getAttribute('data-tone')).toBe('waiting');
    expect(host.querySelector('.ask-waiting-note')?.textContent).toContain('Claude is waiting.');
  });

  it('has no Show in chat for a pane chat\'s ask, which has no row there', async () => {
    await render(view({ noRow: true }));
    expect(host.querySelector('.agent-panel-jump')).toBeNull();
    await render(view());
    expect(host.querySelector('.agent-panel-jump')?.textContent).toContain('Show in chat');
  });

  it('reads the ask\'s first page and the pages before it: its briefs are older than a bounded history', async () => {
    // A history says `more` once it left older entries out (agent chat-history-pages-v1).
    api.history.mockResolvedValue({
      sessionId: 's1', more: true,
      entries: [
        { uuid: 'u3', type: 'user', message: { role: 'user', content: 'Add who found it.' } },
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Ballard and Michel.' }] } },
      ],
    });
    api.earlier
      .mockResolvedValueOnce({
        entries: [
          { uuid: 'u1', type: 'user', message: { role: 'user', content: 'Research the discovery.' } },
          { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Searching.' }] } },
        ],
        done: false, cursor: 's1:20',
      })
      .mockResolvedValueOnce({ entries: [{ uuid: 'u0', type: 'user', message: { role: 'user', content: 'Start.' } }], done: true });
    await render(view({ state: 'done', completedAt: new Date().toISOString() }));
    expect(api.earlier.mock.calls).toEqual([['p1', `ask-${T1}`, 'u3', undefined], ['p1', `ask-${T1}`, 'u1', 's1:20']]);
    const briefs = [...host.querySelectorAll('.agent-brief-text')].map(e => e.textContent);
    expect(briefs).toEqual(['Start.', 'Research the discovery.', 'Add who found it.']);
  });

  it('polls only the first page, carrying the pages it already read instead of reading them again', async () => {
    vi.useFakeTimers();
    try {
      api.history
        .mockResolvedValueOnce({
          sessionId: 's1', more: true,
          entries: [
            { uuid: 'u3', type: 'user', message: { role: 'user', content: 'Add who found it.' } },
            { uuid: 'a2', type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Ballard and Michel.' }] } },
          ],
        })
        // The ask has gone on: the first page moved up, past the pages read before it.
        .mockResolvedValue({
          sessionId: 's1', more: true,
          entries: [
            { uuid: 'a2', type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Ballard and Michel.' }] } },
            { uuid: 'u4', type: 'user', message: { role: 'user', content: 'When did it sink?' } },
            { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'In 1912.' }] } },
          ],
        });
      api.earlier.mockResolvedValue({
        entries: [{ uuid: 'u1', type: 'user', message: { role: 'user', content: 'Research the discovery.' } }],
        done: true,
      });
      await render(view());
      expect(api.earlier).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(ASK_TAB_POLL_MS); });
      expect(api.history).toHaveBeenCalledTimes(2);
      expect(api.earlier).toHaveBeenCalledTimes(1);
      expect([...host.querySelectorAll('.agent-brief-text')].map(e => e.textContent))
        .toEqual(['Research the discovery.', 'Add who found it.', 'When did it sink?']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a divider the first page pinned above the turns, not below the older ones a page brings', async () => {
    // The first page was capped, so its clear divider sits above entries newer
    // than it; the page before them does not reach that divider itself.
    api.history.mockResolvedValue({
      sessionId: 's2', more: true,
      entries: [
        { type: 'context-cleared', at: '2026-01-01T00:00:00.000Z' },
        { uuid: 'u9', type: 'user', message: { role: 'user', content: 'After the clear.' } },
      ],
    });
    api.earlier.mockResolvedValue({ entries: [{ uuid: 'u1', type: 'user', message: { role: 'user', content: 'Before the clear.' } }], done: true });
    await render(view({ state: 'done' }));
    const drawn = [...host.querySelectorAll('.agent-panel-body .sdk-divider, .agent-panel-body .agent-brief-text')]
      .map(e => (e.classList.contains('sdk-divider') ? 'divider' : e.textContent));
    expect(drawn).toEqual(['divider', 'Before the clear.', 'After the clear.']);
    expect(host.querySelectorAll('.sdk-divider').length).toBe(1);
  });

  it('draws the divider once, where the page that brings it puts it', async () => {
    api.history.mockResolvedValue({
      sessionId: 's2', more: true,
      entries: [
        { type: 'context-cleared', at: '2026-01-01T00:00:00.000Z' },
        { uuid: 'u9', type: 'user', message: { role: 'user', content: 'After the clear.' } },
      ],
    });
    // This page reaches the clear itself: its copy is where the divider belongs,
    // and the one the first page kept above the cut goes.
    api.earlier.mockResolvedValue({
      entries: [
        { uuid: 'u1', type: 'user', message: { role: 'user', content: 'Before the clear.' } },
        { type: 'context-cleared', at: '2026-01-01T00:00:00.000Z' },
      ],
      done: true,
    });
    await render(view({ state: 'done' }));
    const drawn = [...host.querySelectorAll('.agent-panel-body .sdk-divider, .agent-panel-body .agent-brief-text')]
      .map(e => (e.classList.contains('sdk-divider') ? 'divider' : e.textContent));
    expect(drawn).toEqual(['Before the clear.', 'divider', 'After the clear.']);
    expect(host.querySelectorAll('.sdk-divider').length).toBe(1);
  });

  it('shows the first page when a page before it cannot be read, and stops paging', async () => {
    api.history.mockResolvedValue({
      sessionId: 's1', more: true,
      entries: [{ uuid: 'u9', type: 'user', message: { role: 'user', content: 'The ask, so far.' } }],
    });
    api.earlier.mockRejectedValue(new Error('the box is away'));
    await render(view({ state: 'done' }));
    expect(host.querySelector('.agent-brief-text')?.textContent).toBe('The ask, so far.');
    expect(host.textContent).not.toContain("Couldn't read the ask's session");
    expect(api.earlier).toHaveBeenCalledTimes(1);
  });

  it('stops paging where a page brought nothing, and when the box says so', async () => {
    api.history.mockResolvedValue({ sessionId: 's1', more: true, entries: [{ uuid: 'u3', type: 'user', message: { role: 'user', content: 'one' } }] });
    api.earlier.mockResolvedValue({ entries: [], done: false });
    await render(view({ state: 'done' }));
    expect(api.earlier).toHaveBeenCalledTimes(1);
  });

  it('loads a cut-short tool_result\'s whole body from the ask\'s own session', async () => {
    const ref = { sessionId: 's1', uuid: 'u2', toolUseId: 't1', chars: 30_000 };
    api.history.mockResolvedValue({
      sessionId: 's1',
      entries: [
        { uuid: 'u1', type: 'user', message: { role: 'user', content: 'Find the todos.' } },
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'grep -rn TODO .' } }] } },
        { uuid: 'u2', type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'first lines\n\n… (30000 more characters)', termag: { kind: 'tool-result', ...ref } }] } },
      ],
    });
    api.toolResult.mockResolvedValue({ found: true, text: 'the whole body', chars: 30_000 });
    await render(view({ state: 'done' }));
    await act(async () => { host.querySelector<HTMLButtonElement>('.sdk-tool-head')!.click(); });
    const load = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => /^Load full output/.test(b.textContent ?? ''))!;
    expect(load.classList.contains('lp-theme')).toBe(true);
    await act(async () => { load.click(); });
    expect(api.toolResult).toHaveBeenCalledWith('p1', `ask-${T1}`, ref);
    expect(host.querySelector('.sdk-tool-result')?.textContent).toBe('the whole body');
  });

  it('waits for the chat\'s views, and says so', async () => {
    await act(async () => {
      root.render(<MemoryRouter><AskTab project={project} workstream="main" agent={{ chat, id: askTabId(T1), title: 'Titanic wreck: discovery' }} /></MemoryRouter>);
    });
    expect(host.textContent).toContain('Its session is loading…');
    expect(api.history).not.toHaveBeenCalled();
  });
});

describe('the ask tab before and after its views', () => {
  it('is looking the ask up, not saying it had no session, until the asks route answers', async () => {
    await render(view({ known: false, chat: null, state: 'starting' }));
    expect(host.textContent).toContain('Looking up this ask…');
    expect(host.textContent).not.toContain('ran without a session');
    expect(api.history).not.toHaveBeenCalled();
  });

  it('says the ask is gone once the chat publishes none', async () => {
    askStore.publish(chat, new Map());
    await act(async () => {
      root.render(<MemoryRouter><AskTab project={project} workstream="main" agent={{ chat, id: askTabId(T1), title: 'Titanic wreck: discovery' }} /></MemoryRouter>);
    });
    expect(host.textContent).toContain('This ask is no longer in the session.');
  });

  it('leads with a delivered reply even while the call that got it is still returning', async () => {
    await render(view({ state: 'done', completedAt: new Date().toISOString(), reply: 'delivered', waiting: 'agent', noWait: false }));
    expect(host.querySelector('.ask-waiting-note')?.textContent).toBe('Returned to Claude. A command in the chat got its reply.');
  });
});

describe('waitingNote', () => {
  const ended = (over: Partial<AskView>) => view({ state: 'done', completedAt: '2026-10-29T13:25:48.000Z', ...over });
  const note = (v: AskView, agent = 'Claude') => { const n = waitingNote(v, agent); return n && `${n.lead}. ${n.text}`; };

  it('says a --no-wait ask whose sender gets a finish notice is read when the notice comes', () => {
    expect(note(view({ notice: 'due' }))).toBe('Completion notice scheduled. Claude sent it with --no-wait and carried on. '
      + 'Termag will try to send a notice when the ask finishes.');
    expect(note(ended({ notice: 'due', reply: 'stored' }))).toBe('Completion notice pending. The ask has finished. The notice is waiting to be sent.');
  });

  it('says the notice was sent, and whether Claude has read the reply since', () => {
    expect(note(ended({ notice: 'sent', reply: 'stored' }))).toBe('Completion notice accepted. The notice may be queued. Parent agent acknowledgment is unknown. '
      + 'The saved reply is available with `termag ask --reply` for up to 14 days. Its answer is below.');
    expect(note(ended({ notice: 'sent', reply: 'delivered' }))).toBe('Returned to Claude. A command in the chat got its reply.');
    expect(note(ended({ state: 'failed', error: 'box_offline', notice: 'sent', reply: 'none' }))).toBe('Completion notice accepted. The notice may be queued. Parent agent acknowledgment is unknown.');
  });

  it('says nobody is waiting only when no notice goes, and that the reply is kept', () => {
    expect(note(view())).toBe('Claude isn’t waiting for a reply. Claude sent it with --no-wait and carried on, and nothing tells the chat when it finishes. '
      + 'Its reply is kept for 14 days: `termag ask --reply` reads it, and its answer shows here.');
    expect(note(ended({ reply: 'stored' }))).toBe('Not sent back to Claude. Claude sent it with --no-wait and carried on, so nothing has read its reply. '
      + 'It is kept for 14 days, and `termag ask --reply` reads it. Its answer is below.');
    expect(note(ended({ reply: 'stored', notice: 'unsent' }))).toBe('Not sent back to Claude. Claude sent it with --no-wait and carried on, and termag’s finish notice couldn’t reach the chat. '
      + 'Its reply is kept for 14 days, and `termag ask --reply` reads it. Its answer is below.');
    expect(note(ended({ reply: 'dropped', noWait: false }))).toBe('Not sent back to Claude. Nothing in the chat is waiting for it any more, so nothing got the reply, and it is no longer kept. Its answer is below.');
    for (const n of [note(view()), note(ended({ reply: 'stored' }))]) expect(n).not.toContain('goes to nobody');
  });

  it('names a Codex chat\'s agent in the lead and the text', () => {
    expect(note(view({ notice: 'due' }), 'Codex')).toBe('Completion notice scheduled. Codex sent it with --no-wait and carried on. '
      + 'Termag will try to send a notice when the ask finishes.');
    expect(note(ended({ notice: 'sent', reply: 'stored' }), 'Codex')).toBe('Completion notice accepted. The notice may be queued. Parent agent acknowledgment is unknown. '
      + 'The saved reply is available with `termag ask --reply` for up to 14 days. Its answer is below.');
    expect(note(view(), 'Codex')).toBe('Codex isn’t waiting for a reply. Codex sent it with --no-wait and carried on, and nothing tells the chat when it finishes. '
      + 'Its reply is kept for 14 days: `termag ask --reply` reads it, and its answer shows here.');
    expect(note(view({ waiting: 'agent', noWait: false }), 'Codex')).toBe('Codex is waiting. A command in the chat is waiting for its reply, and Codex reads it when the ask finishes.');
    expect(note(ended({ reply: 'delivered' }), 'Codex')).toBe('Returned to Codex. A command in the chat got its reply.');
  });

  it('never says whether a command in a pane chat waits, which it can\'t tell', () => {
    const pane = (over: Partial<AskView>) => ({ noRow: true, noWait: false, ...over });
    expect(note(view(pane({ notice: 'due' })))).toBe('Completion notice scheduled. Termag will try to send a notice when the ask finishes.');
    expect(note(view(pane({})))).toBeNull();
    expect(note(ended(pane({ reply: 'stored' })))).toBe('Not sent back to Claude. Nothing has read its reply. It is kept for 14 days, and `termag ask --reply` reads it. Its answer is below.');
    expect(note(ended(pane({ reply: 'stored', notice: 'unsent' })))).toBe('Not sent back to Claude. termag’s finish notice couldn’t reach the chat. '
      + 'Its reply is kept for 14 days, and `termag ask --reply` reads it. Its answer is below.');
    expect(note(ended(pane({ reply: 'dropped' })))).toBe('Not sent back to Claude. Nothing got the reply, and it is no longer kept. Its answer is below.');
  });

  it('starts a sentence about an unknown agent with a capital', () => {
    expect(note(view({ notice: 'due' }), 'the agent')).toBe('Completion notice scheduled. The agent sent it with --no-wait and carried on. '
      + 'Termag will try to send a notice when the ask finishes.');
  });

  it('says Claude is waiting while a call waits for it, whatever the notice', () => {
    expect(note(view({ waiting: 'agent', noWait: false, notice: 'due' }))).toBe('Claude is waiting. A command in the chat is waiting for its reply, and Claude reads it when the ask finishes.');
  });
});
