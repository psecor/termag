// @vitest-environment jsdom
// Above a session's composer, its agents that wait on you: one whose chat runs in the chat runner is read, to answer in place;
// a pane session's prompt is in its pane, which GET …/chat/history doesn't
// read, so its item only opens it.
import { act, useContext } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InboxRow } from '../../mobile/inbox';
import type { Project } from '../../types';
import { AgentsNeedYou, WAITING_POLL_MS } from './AgentsNeedYou';
import { askSends, composerKey } from './AskComposer';

let data: { rows: InboxRow[]; links: unknown[] } | null = null;
vi.mock('./simpleData', () => ({ useSimpleDataIfAny: () => data }));
let projects: Project[] = [];
vi.mock('../../contexts/ProjectContext', () => ({ useProjects: () => ({ projects }) }));
const history = vi.hoisted(() => vi.fn());
vi.mock('../../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  chatApi: { history },
}));
// A history reply's entries are its items here; the cards and the reply box draw only what the strip hands them.
vi.mock('../../chat/sdkChat', async importOriginal => ({
  ...(await importOriginal<typeof import('../../chat/sdkChat')>()),
  fromHistory: (entries: unknown[]) => ({ items: entries }),
}));
vi.mock('./ApprovalCard', async importOriginal => {
  const real = await importOriginal<typeof import('./ApprovalCard')>();
  return {
    ...real,
    // Says whether the strip let it answer (ChatOwnerContext), as the real card's Allow and Deny follow it.
    ApprovalCard: ({ item }: { item: { key: string; state: string } }) =>
      <div className="test-card" data-key={item.key} data-owner={String(useContext(real.ChatOwnerContext))}>{item.state}</div>,
  };
});
vi.mock('./QuestionCard', () => ({ QuestionCard: () => null }));
vi.mock('./AskComposer', async importOriginal => ({
  ...(await importOriginal<typeof import('./AskComposer')>()),
  AskComposer: ({ to }: { to?: string }) => <div className="test-reply" data-to={to ?? 'ask'} />,
}));

function row(workstream: string, status: InboxRow['status']): InboxRow {
  return {
    key: `p1|${workstream}`, projectId: 'p1', projectName: 'p1', workstream, owner: 'ada', shared: false, provider: null,
    instanceId: 'box-1', kind: 'normal', pinned: false, status, waitingReason: 'approval', updatedAt: null, message: null,
    contextTokens: null, rateLimited: null, review: null, ring: null, band: 'other', sessionTitle: `Session ${workstream}`,
  } as InboxRow;
}
const link = (workstream: string) => ({ projectId: 'p1', workstream, parentProjectId: 'p1', parentWorkstream: 'main' });
/** p1, whose `child` workstream runs `provider`. */
const projectWith = (provider: string) => ({
  id: 'p1', workstreams: [{ id: 'w-child', name: 'child' }],
  workflows: [{ type: 'agent', provider: 'claude-chat', workstreamId: null }, { type: 'agent', provider, workstreamId: 'w-child' }],
}) as unknown as Project;

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  history.mockReset();
  history.mockReturnValue(new Promise(() => {}));
  data = { rows: [row('main', 'idle'), row('child', 'waiting')], links: [link('child')] };
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const render = () => act(() => root.render(<AgentsNeedYou chatKey="p1|main" agent="Claude" onOpen={() => {}} />));

describe('AgentsNeedYou', () => {
  it('shows the waiting agents of a session on screen that is an agent itself (a spawned session opened from its parent)', () => {
    projects = [];
    data = {
      rows: [row('main', 'idle'), row('child', 'idle'), row('grand', 'waiting')],
      links: [link('child'), { projectId: 'p1', workstream: 'grand', parentProjectId: 'p1', parentWorkstream: 'child' }],
    };
    act(() => root.render(<AgentsNeedYou chatKey="p1|child" agent="Claude" onOpen={() => {}} />));
    expect(host.querySelector('.agent-needs-you')).not.toBeNull();
    expect(history).toHaveBeenCalledWith('p1', 'grand');
  });

  it("reads a waiting agent's chat when it runs in the chat runner", () => {
    projects = [projectWith('claude-chat')];
    render();
    expect(history).toHaveBeenCalledWith('p1', 'child');
    expect(host.textContent).toContain('Reading what it asked…');
  });

  it("gives a started session's reply box its own words and draft, and an ask's chat its tab's", async () => {
    projects = [projectWith('claude-chat')];
    history.mockResolvedValue({ entries: [], sessionId: 's1', turn: null, running: false });
    const ask = 'ask-cmvtr5x6r0i0lafsfuclk9ed5';
    data = { rows: [row('main', 'idle'), row('child', 'waiting'), row(ask, 'waiting')], links: [link('child'), link(ask)] };
    await act(async () => { root.render(<AgentsNeedYou chatKey="p1|main" agent="Claude" onOpen={() => {}} />); });
    expect([...host.querySelectorAll('.test-reply')].map(e => e.getAttribute('data-to')).sort()).toEqual(['ask', 'session']);
  });

  it("settles the reply box's queued sends as each read says the box took them", async () => {
    projects = [projectWith('claude-chat')];
    const key = composerKey({ projectId: 'p1', workstream: 'child' }, 'session');
    askSends.start(key);
    askSends.finish(key, { draft: 'Go on.', text: 'Go on.' }, true, Date.now() - 1000);
    expect(askSends.of(key).held).toHaveLength(1);
    history.mockResolvedValue({ entries: [], sessionId: 's1', turn: null, running: false, queued: 0 });
    await act(async () => { root.render(<AgentsNeedYou chatKey="p1|main" agent="Claude" onOpen={() => {}} />); });
    expect(askSends.of(key).held).toHaveLength(0);
  });

  it("settles the reply box's queued sends by the send ids the read names", async () => {
    projects = [projectWith('claude-chat')];
    const key = composerKey({ projectId: 'p1', workstream: 'child' }, 'session');
    askSends.start(key);
    askSends.finish(key, { draft: 'Go on.', text: 'Go on.', sendId: 'send-aaaa-0001' }, true, Date.now() - 1000);
    // Something else waits on that chat, but not the reply box's send: it started.
    history.mockResolvedValue({ entries: [], sessionId: 's1', turn: null, running: true, queued: 1, queuedSendIds: [] });
    await act(async () => { root.render(<AgentsNeedYou chatKey="p1|main" agent="Claude" onOpen={() => {}} />); });
    expect(askSends.of(key).held).toHaveLength(0);
  });

  it("settles the reply box's queued sends with a read that answers after the item unmounted", async () => {
    projects = [projectWith('claude-chat')];
    const key = composerKey({ projectId: 'p1', workstream: 'child' }, 'session');
    askSends.start(key);
    askSends.finish(key, { draft: 'Go on.', text: 'Go on.' }, true, Date.now() - 1000);
    let answer!: (r: unknown) => void;
    history.mockReturnValue(new Promise(r => { answer = r; }));
    render();
    // The box took the reply and the row stopped waiting: the item goes before its read answers.
    data = { rows: [row('main', 'idle'), row('child', 'working')], links: [link('child')] };
    render();
    expect(host.querySelector('.agent-needs-you-item')).toBeNull();
    await act(async () => { answer({ entries: [], sessionId: 's1', turn: null, running: true, queued: 0 }); });
    expect(askSends.of(key).held).toHaveLength(0);
  });

  it('only opens a waiting pane session, whose prompt is in its pane, and never asks for its history', () => {
    projects = [projectWith('claude')];
    render();
    expect(history).not.toHaveBeenCalled();
    expect(host.textContent).toContain('open it to answer');
    expect(host.textContent).not.toContain('Reading what it asked…');
    expect(host.querySelector('.agent-needs-you-open')).not.toBeNull();
  });

  it("reads a waiting ask's chat in place even where the project's own agent runs in a pane", async () => {
    projects = [projectWith('claude')];
    const ask = 'ask-cmvtr5x6r0i0lafsfuclk9ed5';
    data = { rows: [row('main', 'idle'), row(ask, 'waiting')], links: [link(ask)] };
    // The project's main workflow is a pane agent's, which is what isSdkChat falls back to for a workstream it has no row for.
    (projects[0] as unknown as { workflows: Array<{ provider: string; workstreamId: string | null }> }).workflows[0].provider = 'claude';
    render();
    expect(history).toHaveBeenCalledWith('p1', ask);
    expect(host.textContent).toContain('Reading what it asked…');
  });

  it('drops what it read before the project loaded once the project says the session is in its pane', async () => {
    projects = [];
    history.mockResolvedValue({ entries: [], sessionId: 's1', turn: null, running: false });
    await act(async () => { root.render(<AgentsNeedYou chatKey="p1|main" agent="Claude" onOpen={() => {}} />); });
    expect(host.querySelector('.test-reply')).not.toBeNull();
    projects = [projectWith('claude')];
    await act(async () => { root.render(<AgentsNeedYou chatKey="p1|main" agent="Claude" onOpen={() => {}} />); });
    expect(host.querySelector('.test-reply')).toBeNull();
    expect(host.textContent).toContain('open it to answer');
    expect(host.textContent).not.toContain('Answered');
  });
});

describe('AgentsNeedYou over time', () => {
  beforeEach(() => { vi.useFakeTimers(); projects = [projectWith('claude-chat')]; });
  afterEach(() => { vi.useRealTimers(); });
  const reply = (state: string) => ({ entries: [{ kind: 'approval', key: 'ap1', state }], sessionId: 's1', turn: null, running: true });
  const settle = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
  const nextRead = () => act(async () => { await vi.advanceTimersByTimeAsync(WAITING_POLL_MS); });

  it('keeps an approval it showed, with its outcome, once answered, and never puts a reply box on the turn going again', async () => {
    history.mockResolvedValueOnce(reply('waiting')).mockResolvedValue(reply('allowed'));
    render();
    await settle();
    expect(host.querySelector('.test-card')?.textContent).toBe('waiting');
    await nextRead();
    expect(history).toHaveBeenCalledTimes(2);
    expect(host.querySelector('.test-card')?.textContent).toBe('allowed');
    expect(host.querySelector('.test-reply')).toBeNull();
  });

  it("lets only the agent's owner answer its approval: one in a project shared with you shows it, unanswerable", async () => {
    // An ask to a project shared with you: its chat (ask-<thread>) is on that project, which is loaded (a row's role is
    // its project's), so the strip reads it as an ask, not as a session whose project hasn't loaded.
    const ask = 'ask-0123abcd';
    projects = [projectWith('claude-chat'), { id: 'p2', role: 'collaborator', workstreams: [], workflows: [] } as unknown as Project];
    data = {
      rows: [row('main', 'idle'), { ...row(ask, 'waiting'), key: `p2|${ask}`, projectId: 'p2', projectName: 'p2', shared: true }],
      links: [{ projectId: 'p2', workstream: ask, parentProjectId: 'p1', parentWorkstream: 'main' }],
    };
    history.mockResolvedValue(reply('waiting'));
    render();
    await settle();
    expect(history).toHaveBeenCalledWith('p2', ask);
    expect(host.querySelector('.test-card')?.getAttribute('data-owner')).toBe('false');
    data = { rows: [row('main', 'idle'), row('child', 'waiting')], links: [link('child')] };
    render();
    await settle();
    expect(host.querySelector('.test-card')?.getAttribute('data-owner')).toBe('true');
  });

  it('drops an approval it held, and its Answered note, once the loaded project says the session is in its pane', async () => {
    projects = [];
    history.mockResolvedValueOnce(reply('waiting')).mockResolvedValue({ entries: [], sessionId: 's1', turn: null, running: true });
    render();
    await settle();
    expect(host.querySelector('.test-card')?.textContent).toBe('waiting');
    await nextRead();
    expect(host.textContent).toContain('Answered');
    projects = [projectWith('claude')];
    render();
    expect(host.textContent).not.toContain('Answered');
    expect(host.querySelector('.test-card')).toBeNull();
    expect(host.querySelector('.test-reply')).toBeNull();
    expect(host.textContent).toContain('open it to answer');
  });

  it("says it couldn't read what the agent asked, and stops reading a chat that 404s", async () => {
    history.mockRejectedValue(Object.assign(new Error('Not found'), { response: { status: 404 } }));
    render();
    await settle();
    expect(host.textContent).toContain('Couldn’t read what it asked');
    expect(host.textContent).not.toContain('Reading what it asked…');
    await nextRead();
    expect(history).toHaveBeenCalledTimes(1);
  });

  it('reads again after a failure that may mend', async () => {
    history.mockRejectedValueOnce(new Error('Network Error')).mockResolvedValue(reply('waiting'));
    render();
    await settle();
    expect(host.textContent).toContain('Couldn’t read what it asked');
    await nextRead();
    expect(host.querySelector('.test-card')?.textContent).toBe('waiting');
  });
});
