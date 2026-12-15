import { describe, it, expect } from 'vitest';
import type { InboxRow } from '../mobile/inbox';
import type { Project } from '../types';
import type { Block } from './paneChat';
import { askPlaceholderProjects, boxLabel, chatHref, chatRowName, chatRows, isAskChatWorkstream, withoutAskPlaceholders, conversationBlocks, fullUiHref, isSdkChat, repoNeedsTrust, repoSlug, repoStartsTrusted, runConversationHref, sessionHasChat, showAnswerKeys, sidebarLine, statusLine, chatAgentOf } from './simpleChat';

function row(over: Partial<InboxRow>): InboxRow {
  return {
    key: 'p|main', projectId: 'p', projectName: 'p', workstream: 'main', owner: 'u', shared: false,
    provider: 'claude', instanceId: 'box', kind: 'normal', pinned: false, status: 'idle',
    waitingReason: null, updatedAt: '2026-10-15T10:00:00Z', message: null, contextTokens: null,
    rateLimited: null, review: null, ring: null, band: 'other',
    ...over,
  };
}

describe('chatRows', () => {
  it('drops MetaTerm and cloud sessions', () => {
    const rows = chatRows([
      row({ key: 'a', projectId: 'a' }),
      row({ key: 'm', projectId: 'm', kind: 'metaterm' }),
      row({ key: 'c', projectId: 'c', kind: 'cloud' }),
    ]);
    expect(rows.map(r => r.key)).toEqual(['a']);
  });

  it('puts chats that need you first, then running ones', () => {
    const rows = chatRows([
      row({ key: 'idle', band: 'other', updatedAt: '2026-10-15T12:00:00Z' }),
      row({ key: 'run', band: 'running', status: 'working' }),
      row({ key: 'ask', band: 'attention', status: 'waiting', waitingReason: 'user_input' }),
    ]);
    expect(rows.map(r => r.key)).toEqual(['ask', 'run', 'idle']);
  });
});

describe('statusLine', () => {
  it('shows setup before anything the agent says', () => {
    expect(statusLine({ status: 'working', setupLabel: 'cloning' })).toEqual({ tone: 'setup', text: 'Working · setting up · cloning' });
  });

  it('says when the box agent is offline', () => {
    expect(statusLine({ status: 'working', offline: true }).tone).toBe('offline');
  });

  it('says the box is waking, by name, when it is offline on its way back', () => {
    expect(statusLine({ status: 'idle', offline: true, waking: 'dev' })).toEqual({ tone: 'setup', text: 'Working · waking dev…' });
    expect(statusLine({ status: 'idle', offline: false, waking: 'dev' }).tone).toBe('idle');
  });

  it('names the running tool, else the spinner, else just working', () => {
    expect(statusLine({ status: 'working', message: 'Bash(npm test)' }).text).toBe('Working · Bash(npm test)');
    expect(statusLine({ status: 'working', spinner: '✻ Channeling… (12s)' }).text).toBe('Working · channeling… (12s)');
    expect(statusLine({ status: 'working' }).text).toBe('Working');
  });

  it('says what a waiting agent wants', () => {
    expect(statusLine({ status: 'waiting', waitingReason: 'user_input' }).text).toBe('Needs you · a question');
    expect(statusLine({ status: 'waiting', waitingReason: 'approval', message: 'Claude needs your permission to use Bash' }).text)
      .toBe('Needs you · approval · Claude needs your permission to use Bash');
  });

  it('reads idle as the user’s turn and anything else as not running', () => {
    expect(statusLine({ status: 'idle' })).toEqual({ tone: 'idle', text: 'Idle · your turn' });
    expect(statusLine({ status: 'not_running' }).tone).toBe('off');
    expect(statusLine({ status: undefined }).tone).toBe('off');
  });
});

describe('showAnswerKeys', () => {
  it('shows while waiting or while a question is on screen, never otherwise', () => {
    expect(showAnswerKeys('waiting', 0)).toBe(true);
    expect(showAnswerKeys('working', 3)).toBe(true);
    expect(showAnswerKeys('working', 0)).toBe(false);
    expect(showAnswerKeys('idle', 0)).toBe(false);
  });
});

describe('links', () => {
  it('builds the chat URL, with the workstream only when it is not main', () => {
    expect(chatHref('p1', 'main')).toBe('/p/p1');
    expect(chatHref('p1', 'feature x')).toBe('/p/p1?ws=feature%20x');
  });

  it('sends a run\'s conversation to the simple UI', () => {
    expect(runConversationHref('p1', 'run-20261020-0900')).toBe('/p/p1?ws=run-20261020-0900');
  });

  it('says which Lab links have a conversation in the chat', () => {
    const ws = (name: string, archived = false) => ({ id: name, name, archived });
    const projects = [
      { id: 'p1', workstreams: [ws('main'), ws('feat'), ws('old', true)] },
      { id: 'auto', kind: 'automation' as const, workstreams: [ws('main'), ws('run-20261109-0900')] },
      { id: 'tower', kind: 'metaterm' as const, workstreams: [ws('main')] },
    ] as unknown as Parameters<typeof sessionHasChat>[0];
    expect(sessionHasChat(projects, 'p1', 'main')).toBe(true);
    expect(sessionHasChat(projects, 'p1', 'feat')).toBe(true);
    expect(sessionHasChat(projects, 'auto', 'run-20261109-0900')).toBe(true);
    // An automation's main has no agent; MetaTerm isn't a chat.
    expect(sessionHasChat(projects, 'auto', 'main')).toBe(false);
    expect(sessionHasChat(projects, 'tower', 'main')).toBe(false);
    // Not in the list (archived, someone else's, gone), or no such live session.
    expect(sessionHasChat(projects, 'gone', 'main')).toBe(false);
    expect(sessionHasChat(projects, 'p1', 'nope')).toBe(false);
    expect(sessionHasChat(projects, 'p1', 'old')).toBe(false);
  });

  it('builds the full-UI deep link', () => {
    expect(fullUiHref('p1')).toBe('/labs?project=p1&lab=1');
    expect(fullUiHref('p1', 'tui')).toBe('/labs?project=p1&ws=tui&lab=1');
    expect(fullUiHref(null)).toBe('/labs');
  });
});

describe('repoSlug', () => {
  it('reads https and ssh GitHub URLs', () => {
    expect(repoSlug('https://github.com/acme/web')).toBe('acme/web');
    expect(repoSlug('https://github.com/acme/web.git')).toBe('acme/web');
    expect(repoSlug('git@github.com:acme/web.git')).toBe('acme/web');
  });

  it('is null for nothing or a non-GitHub URL', () => {
    expect(repoSlug(null)).toBeNull();
    expect(repoSlug('https://gitlab.com/acme/web')).toBeNull();
  });
});

describe('conversationBlocks', () => {
  const sys = (text: string): Block => ({ kind: 'system', text });

  it('drops what the pane printed before the first turn', () => {
    const blocks: Block[] = [
      sys('To run a command as administrator (user "root"), use "sudo <command>".\n[box-1] ~/p $ claude'),
      { kind: 'you', text: 'hello' },
      { kind: 'agent', text: 'Hi.' },
    ];
    expect(conversationBlocks(blocks).map(b => b.kind)).toEqual(['you', 'agent']);
  });

  it('keeps unrecognised text after the first turn, which may be the agent talking', () => {
    const blocks: Block[] = [sys('banner'), { kind: 'you', text: 'hello' }, sys('noted: hello')];
    expect(conversationBlocks(blocks)).toEqual([{ kind: 'you', text: 'hello' }, sys('noted: hello')]);
  });

  it('shows nothing before the agent has had a turn', () => {
    expect(conversationBlocks([sys('$ claude'), sys('Welcome to Claude Code')])).toEqual([]);
    expect(conversationBlocks([])).toEqual([]);
  });

  it('starts at a capture that opens mid-turn', () => {
    const blocks: Block[] = [{ kind: 'agent', text: 'the tail of an answer', partial: true }];
    expect(conversationBlocks(blocks)).toEqual(blocks);
  });
});

describe('isSdkChat', () => {
  const ws = [{ id: 'w-main', name: 'main' }, { id: 'w-tui', name: 'tui' }] as never;
  const wf = (workstreamId: string, provider: string) => ({ id: workstreamId, type: 'agent', provider, server: '', projectId: 'p', workstreamId });

  it('is the chat provider on the workstream, else on main', () => {
    expect(isSdkChat({ workstreams: ws, workflows: [wf('w-main', 'claude-chat')] as never }, 'main')).toBe(true);
    expect(isSdkChat({ workstreams: ws, workflows: [wf('w-main', 'claude-chat')] as never }, 'tui')).toBe(true);
    expect(isSdkChat({ workstreams: ws, workflows: [wf('w-main', 'claude-chat'), wf('w-tui', 'claude')] as never }, 'tui')).toBe(false);
    expect(isSdkChat({ workstreams: ws, workflows: [wf('w-main', 'pi-chat')] as never }, 'main')).toBe(true);
    expect(isSdkChat({ workstreams: ws, workflows: [wf('w-main', 'pi')] as never }, 'main')).toBe(false);
  });

  it('is false for a pane agent or no agent', () => {
    expect(isSdkChat({ workstreams: ws, workflows: [wf('w-main', 'claude')] as never }, 'main')).toBe(false);
    expect(isSdkChat({ workstreams: ws, workflows: [] }, 'main')).toBe(false);
  });
});

describe('repoNeedsTrust', () => {
  it('asks for every repository, including the org owners, and for no repository', () => {
    expect(repoNeedsTrust('https://github.com/example-org/webapp.git')).toBe(true);
    expect(repoNeedsTrust('https://github.com/Example-Team/termag')).toBe(true);
    expect(repoNeedsTrust('https://github.com/e2e-org/sample')).toBe(true);
    expect(repoNeedsTrust('git@github.com:someone/fork.git')).toBe(true);
    expect(repoNeedsTrust('https://example.com/x/y.git')).toBe(true);
    expect(repoNeedsTrust(null)).toBe(true);
  });
});

describe('repoStartsTrusted', () => {
  it('starts nothing trusted while no owner is listed', () => {
    expect(repoStartsTrusted('https://github.com/example-org/webapp.git')).toBe(false);
    expect(repoStartsTrusted('git@github.com:example-team/termag.git')).toBe(false);
  });

  it('stays opt-in for every other owner, a lookalike host, and no repository', () => {
    expect(repoStartsTrusted('https://github.com/e2e-org/sample')).toBe(false);
    expect(repoStartsTrusted('https://github.com/example-org-evil/x')).toBe(false);
    expect(repoStartsTrusted('https://github.com/not-example-org/x')).toBe(false);
    expect(repoStartsTrusted('https://github.com/example-team-extra/x')).toBe(false);
    expect(repoStartsTrusted('git@github.com:someone/fork.git')).toBe(false);
    expect(repoStartsTrusted('https://example.com/example-org/x.git')).toBe(false);
    expect(repoStartsTrusted('https://evilgithub.com/example-org/webapp')).toBe(false);
    expect(repoStartsTrusted('https://github.com/example-org/webapp/tree/main')).toBe(false);
    expect(repoStartsTrusted(null)).toBe(false);
    expect(repoStartsTrusted(undefined)).toBe(false);
    expect(repoStartsTrusted('')).toBe(false);
  });
});

describe('chatRowName', () => {
  const row = { projectName: 'termag', workstream: 'fix-auth', sessionTitle: 'Login rate limiting' };

  it('leads with the title, the project secondary, and never the workstream', () => {
    expect(chatRowName(row)).toEqual({ title: 'Login rate limiting', where: 'termag', ask: false });
    expect(chatRowName({ ...row, workstream: 'main' })).toEqual({ title: 'Login rate limiting', where: 'termag', ask: false });
  });

  it('names the row by the fallback before Claude has titled the session: the project for main, else the workstream', () => {
    expect(chatRowName({ ...row, sessionTitle: null })).toEqual({ title: 'fix-auth', where: 'termag', ask: false });
    expect(chatRowName({ ...row, sessionTitle: '   ' }).title).toBe('fix-auth');
    expect(chatRowName({ projectName: 'termag', workstream: 'main' })).toEqual({ title: 'termag', where: null, ask: false });
  });

  it("leads an ask with its title, flag or not, and puts Claude's session title second", () => {
    const ask = { projectName: 'termag-3', workstream: 'ask-t1', askThreadId: 't1', askTitle: 'Readable names', sessionTitle: 'Rename ask rows' };
    expect(chatRowName(ask)).toEqual({ title: 'Readable names', where: 'Rename ask rows', ask: true });
    expect(chatRowName({ ...ask, sessionTitle: 'Readable names' }).where).toBeNull();
    // An untitled thread is called by its id, never by Claude's title or anything from its prompt; that title comes second.
    expect(chatRowName({ ...ask, askTitle: null })).toEqual({ title: 'ask-t1', where: 'Rename ask rows', ask: true });
  });
});

describe('sidebarLine', () => {
  it('says what the open chat\'s header says, with Claude\'s last words', () => {
    const r = row({ status: 'working', message: 'Bash(ls -la)' });
    expect(sidebarLine(r, { tone: 'working', text: 'Working · Bash · ls -la', preview: 'Let me look.' }, 'done'))
      .toEqual({ state: 'Working · Bash · ls -la', message: 'Let me look.', glyph: 'working' });
    expect(sidebarLine(r, { tone: 'setup', text: 'Working · setting up', preview: null }, 'done').glyph).toBe('working');
    expect(sidebarLine(r, { tone: 'error', text: 'Idle · stopped', preview: null }, 'done').glyph).toBe('idle');
  });

  it('says a chat still coming up is setting up, not "Not running"', () => {
    expect(sidebarLine(row({ status: 'not_running' }), undefined, 'cloning')).toEqual({ state: 'Working · setting up', message: null, glyph: 'working' });
    expect(sidebarLine(row({ status: 'not_running' }), undefined, 'done').state).not.toBe('Working · setting up');
  });

  it('says a chat whose setup failed is not running, not working: it never finishes, so no spinner', () => {
    expect(sidebarLine(row({ status: 'not_running' }), undefined, 'failed')).toEqual({ state: 'Not running · setup failed', message: null, glyph: 'not_running' });
    // Not even with a message held for it (refused once the sweep reaches it).
    expect(sidebarLine(row({ status: 'not_running', heldWaiting: 1 }), undefined, 'failed').glyph).toBe('not_running');
  });

  // ("the new box seemed to disappear"): between its clone and its first turn a new session read Not
  // running, which the sidebar hides; with its first message waiting on the orchestrator it's starting.
  it('says a chat whose first message waits on the orchestrator is starting, not "Not running"', () => {
    expect(sidebarLine(row({ status: 'not_running', heldWaiting: 1 }), undefined, 'ready')).toEqual({ state: 'Working · starting', message: null, glyph: 'working' });
    expect(sidebarLine(row({ status: 'not_running', heldWaiting: 0 }), undefined, 'ready').glyph).toBe('not_running');
    // Once its turn runs, its own status says so.
    expect(sidebarLine(row({ status: 'working', heldWaiting: 1 }), undefined, 'ready').glyph).toBe('working');
    expect(sidebarLine(row({ status: 'not_running', heldWaiting: 1 }), undefined, 'ready').state).not.toBe('Not running');
  });

  it('otherwise reads the status pipeline', () => {
    expect(sidebarLine(row({ status: 'idle', message: 'All green.' }), undefined, 'done')).toMatchObject({ message: 'All green.', glyph: 'idle' });
  });
});

describe('boxLabel', () => {
  it('names the box a session runs on, even when it repeats the project', () => {
    expect(boxLabel(row({ projectName: 'sysadmin' }), 'psecor-dev02')).toBe('psecor-dev02');
    expect(boxLabel(row({ projectName: 'sysadmin' }), 'sysadmin')).toBe('sysadmin');
  });

  it("says whose box a shared session is on when the box isn't listed", () => {
    expect(boxLabel(row({ shared: true, owner: 'ada' }), undefined)).toBe("ada's box");
    expect(boxLabel(row({ shared: false }), undefined)).toBeNull();
  });

  it('has nothing for a session with no box', () => {
    expect(boxLabel(row({ instanceId: null }), 'psecor-dev02')).toBeNull();
  });
});

describe('ask placeholders', () => {
  const ws = (name: string, createdAt: string, extra: Partial<Project['workstreams'][number]> = {}) => ({
    id: name, projectId: 'p', name, branch: name, archived: false, lastActiveAt: createdAt, createdAt, updatedAt: createdAt, ...extra,
  });
  const project = (id: string, workstreams: ReturnType<typeof ws>[], extra: Partial<Project> = {}): Project => ({
    id, name: 'termag-3', archived: false, createdAt: T, workflows: [], workstreams, ...extra,
  });
  const T = '2026-10-26T10:00:00Z';
  const SOON = '2026-10-26T10:12:00Z';
  const ASK = 'ask-cmvpvqxse19rwex4apfh334ld';
  const thread = (parentProjectId: string | null) => ({ askThread: { id: 't', title: 'x', parentProjectId, parentWorkstream: parentProjectId ? 'main' : null } });

  it('takes a new project, made by ask --new-box: recorded, with an ask from a session, and an unused main', () => {
    const hosts = askPlaceholderProjects([project('new', [ws('main', T), ws(ASK, SOON, thread('orch'))], { createdFor: 'ask' })]);
    expect([...hosts]).toEqual(['new']);
  });

  it('takes an old or unlabelled project the same way: it has asks and its main was never used, whoever made it and when', () => {
    const hosts = askPlaceholderProjects([
      // An old CLI's: no record, asks that name no sender.
      project('old', [ws('main', T), ws(ASK, SOON, thread(null))]),
      // Made by hand or by another agent, asked days later, beside work of its own.
      project('by-hand', [ws('main', T), ws('feature', SOON), ws('ask-cmvpvqzob19srex4ak3hat0ed', '2026-10-30T10:00:00Z', thread('orch'))]),
      // A workstream that only looks like an ask's chat counts by its name too.
      project('named', [ws('main', T), ws('ask-cmvpvr0by19t1ex4aevd9iv3e', SOON)]),
    ]);
    expect([...hosts]).toEqual(['old', 'by-hand', 'named']);
  });

  it('never takes a project whose main was used: turns or typing, a session title or a stored transcript', () => {
    const hosts = askPlaceholderProjects([
      project('turns', [ws('main', T, { hasTurns: true }), ws(ASK, SOON, thread('orch'))]),
      project('titled', [ws('main', T, { sessionTitle: 'Fix the flag' }), ws(ASK, SOON, thread('orch'))]),
      project('transcript', [ws('main', T, { hasTranscript: true }), ws(ASK, SOON, thread('orch'))]),
      project('recorded-but-used', [ws('main', T, { hasTranscript: true })], { createdFor: 'ask' }),
    ]);
    expect(hosts.size).toBe(0);
  });

  it('never takes a project with no asks, unless it is recorded as made for one (its first ask has no chat yet)', () => {
    const hosts = askPlaceholderProjects([
      project('no-asks', [ws('main', T), ws('feature', SOON)]),
      project('archived-ask', [ws('main', T), ws(ASK, SOON, { archived: true })]),
      project('ask-me', [ws('main', T), ws('ask-me', SOON)]),
      project('just-made', [ws('main', T)], { createdFor: 'ask' }),
    ]);
    expect([...hosts]).toEqual(['just-made']);
    expect(isAskChatWorkstream('ask-cmvpvr0by19t1ex4aevd9iv3e')).toBe(true);
    expect(isAskChatWorkstream('ask-Fix')).toBe(false);
  });

  it("drops the main of such a project while it has never run and isn't open", () => {
    const hosts = new Set(['p']);
    const rows = [
      row({ key: 'p|main', status: 'not_running' }),
      row({ key: 'p|ask-cmvpvqxse19rwex4apfh334ld', workstream: 'ask-cmvpvqxse19rwex4apfh334ld' }),
      row({ key: 'q|main', projectId: 'q', status: 'not_running' }),
    ];
    expect(withoutAskPlaceholders(rows, hosts, new Set()).map(r => r.key)).toEqual(['p|ask-cmvpvqxse19rwex4apfh334ld', 'q|main']);
  });

  it('drops it while its agent sits at its prompt, Ready, having done nothing', () => {
    expect(withoutAskPlaceholders([row({ status: 'idle' })], new Set(['p']), new Set())).toHaveLength(0);
  });

  it('keeps it when it is working or needs you, has a title or is open', () => {
    const hosts = new Set(['p']);
    expect(withoutAskPlaceholders([row({ status: 'working' })], hosts, new Set())).toHaveLength(1);
    expect(withoutAskPlaceholders([row({ status: 'waiting' })], hosts, new Set())).toHaveLength(1);
    expect(withoutAskPlaceholders([row({ status: 'not_running', sessionTitle: 'Look at logs' })], hosts, new Set())).toHaveLength(1);
    expect(withoutAskPlaceholders([row({ status: 'not_running' })], hosts, new Set(['p|main']))).toHaveLength(1);
  });
});

describe('chatAgentOf', () => {
  const projectOn = (provider: string, backend: string | null = null) => ({
    workstreams: [{ id: 'w1', name: 'main' }, { id: 'w2', name: 'review' }],
    workflows: [{ type: 'agent', provider: 'claude', workstreamId: 'w1' }, { type: 'agent', provider, backend, workstreamId: 'w2' }],
  } as unknown as Parameters<typeof chatAgentOf>[0]);
  it("is Claude Code for Claude's chat, and the engine's own agent, without Claude's picker, for a Cursor review chat", () => {
    expect(chatAgentOf(projectOn('claude-chat'), 'review')).toMatchObject({ name: 'Claude', claudeCode: true, readTier: expect.stringContaining('Read, Grep and Glob') });
    expect(chatAgentOf(projectOn('cursor-chat'), 'review')).toMatchObject({ name: 'Cursor', claudeCode: false, readTier: expect.stringContaining('plan mode') });
    expect(chatAgentOf(projectOn('cursor-chat'), 'main')).toMatchObject({ name: 'Claude', claudeCode: true });
    // Devin's review chat names Devin, has no Claude model picker, and its read tier is its ask mode.
    expect(chatAgentOf(projectOn('devin-chat'), 'review')).toMatchObject({ name: 'Devin', claudeCode: false, picksModel: false, readTier: expect.stringContaining('ask mode') });
    // Codex isn't Claude Code, but it picks its GPT model (and a Claude pick takes the chat back).
    expect(chatAgentOf(projectOn('codex-chat'), 'review')).toMatchObject({ name: 'Codex', claudeCode: false, picksModel: true, readTier: expect.stringContaining('only with Full access') });
    // Pi (a Self-hosted chat) keeps the picker too, so a session sent on GLM can switch back.
    expect(chatAgentOf(projectOn('pi-chat', 'selfhost'), 'review')).toMatchObject({ name: 'pi', claudeCode: false, picksModel: true, readTier: expect.stringContaining('read, grep, find and ls') });
    // A Self-hosted workflow with no backend is an older automation's run chat: Claude's default, so no picker.
    expect(chatAgentOf(projectOn('pi-chat'), 'review')).toMatchObject({ name: 'pi', claudeCode: false, picksModel: false });
    expect(chatAgentOf(projectOn('claude-chat'), 'review').picksModel).toBe(true);
  });
  // a chat on Kimi waiting for its box (no history yet) is named by its workflow's model, never "Claude".
  it("names a Fireworks or Gateway model's chat by its model, and Claude's chat Claude", () => {
    const on = (backend: string | null, model: string | null) => ({
      workstreams: [{ id: 'w1', name: 'main' }],
      workflows: [{ type: 'agent', provider: 'claude-chat', backend, model, workstreamId: 'w1' }],
    } as unknown as Parameters<typeof chatAgentOf>[0]);
    expect(chatAgentOf(on('fireworks', 'accounts/fireworks/models/kimi-k2p5'), 'main')).toMatchObject({ name: 'Kimi', claudeCode: true });
    expect(chatAgentOf(on('fireworks', 'accounts/fireworks/models/glm-4p6'), 'main').name).toBe('GLM');
    expect(chatAgentOf(on('vercel', 'moonshotai/kimi-k3'), 'main').name).toBe('Kimi');
    expect(chatAgentOf(on(null, null), 'main').name).toBe('Claude');
    // A workstream with no agent of its own takes the main one's model, not the first workflow's.
    const fallback = { workstreams: [{ id: 'w1', name: 'other' }, { id: 'w2', name: 'main' }, { id: 'w3', name: 'x' }],
      workflows: [{ type: 'agent', provider: 'claude-chat', backend: 'fireworks', model: 'kimi-k3', workstreamId: 'w1' }, { type: 'agent', provider: 'claude-chat', backend: null, workstreamId: 'w2' }] } as unknown as Parameters<typeof chatAgentOf>[0];
    expect(chatAgentOf(fallback, 'x').name).toBe('Claude');
  });
});
