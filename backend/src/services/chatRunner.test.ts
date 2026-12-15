import { describe, expect, it, vi } from 'vitest';

// setStatus writes through to session_statuses; without a database that write
// fails and logs after the file's last test, which vitest reports as a teardown error.
const db = vi.hoisted(() => ({ workstreamUpdateMany: vi.fn(async (_args: unknown) => ({ count: 1 })) }));
vi.mock('../db', () => ({
  prisma: {
    sessionStatus: { upsert: vi.fn(async () => ({})), deleteMany: vi.fn(async () => ({ count: 0 })) },
    workstream: { updateMany: db.workstreamUpdateMany },
  },
}));
import { renameSessionFor, saveSessionTitle, sessionTitleOf, SESSION_TITLE_MAX, chatContextAction, chatContextActions, chatContextRefusals, chatInterruptRpcPayload, chatKeyFor, chatRequireCheckout, chatResumeClaimPayload, chatRpcFailure, chatSendRpcPayload, chatSendsLive, chatStopScope, chatStopsTurn, chatTargetError, chatTextError, orchestratorChatRefusal, clearChatsOnBox, historyTerminalHolds, isIdleShell, mayReceiveChat, paneProbeKind, paneStillHolds, permissionModeForAgent, probeFromForeground, reconcileChatStatus, resumeSessionId, resumeDecision, statusForChatEvent, sweepStaleChatStatus, terminalHoldsChat, toolCallLabel, CHAT_INTERRUPT_CAPABILITY, CHAT_LIVE_CAPABILITY, CHAT_ORCHESTRATOR_CAPABILITY, CHAT_CONTEXT_CAPABILITY, CHAT_RUNNER_CAPABILITY, CHAT_STATUS_SOURCE, CHAT_TRUST_CAPABILITY, SPACE_MEMORY_CAPABILITY, chatHistoryFromStore, CHAT_BOX_NOTICE_CAPABILITY, ownerOnlyChatEvent, chatPushRoute, chatEngineRefusal, chatEngineTakesImages, chatEngineTakesImagesWhenStored, chatTerminalRefusal, CHAT_CURSOR_CAPABILITY, CHAT_DEVIN_CAPABILITY, SENT_CHAT_ENGINES, chatEnginesOf, chatStatusSource, isChatStatusSource, CHAT_CODEX_CAPABILITY, CHAT_CODEX_STEER, CHAT_SESSION_HEAL_CAPABILITY, CHAT_AGENTS_PANEL_CAPABILITY, type SpaceTurnFields } from './chatRunner';
import { sessionBelongsToUser, sessionName } from './tmux';
import { getStatus, setStatus } from './status';
import { settleTurnPost } from './sessionTurns';
import { statusKey } from './statusKey';

describe('chatKeyFor', () => {
  it('is a flat name the box agent accepts', () => {
    // Keyed by the workstream id, not its name, so a rename keeps the key.
    expect(chatKeyFor('cmva5ktbm000cjuwdffqdnfnm', 'cmvwrk0000workstreamid1')).toBe('cmva5ktbm000cjuwdffqdnfnm--cmvwrk0000workstreamid1');
    expect(chatKeyFor('p1', 'ws1')).toMatch(/^[A-Za-z0-9_.-]+$/);
  });
});

describe('chatTextError', () => {
  it('wants some text, not too much', () => {
    expect(chatTextError('fix the bug')).toBeNull();
    expect(chatTextError('   ')).toBe('text is required');
    expect(chatTextError(undefined)).toBe('text is required');
    expect(chatTextError('x'.repeat(100_001))).toMatch(/longer than/);
  });

  it('lets a message with images have no text', () => {
    expect(chatTextError('', true)).toBeNull();
    expect(chatTextError('  ', true)).toBeNull();
    expect(chatTextError(undefined, true)).toBe('text is required');
    expect(chatTextError('', false)).toBe('text is required');
  });
});

describe('statusForChatEvent', () => {
  it('works from the turn start and rests at the turn end', () => {
    expect(statusForChatEvent({ type: 'turn-start', text: 'hi' })).toEqual({ status: 'working', message: 'Thinking' });
    expect(statusForChatEvent({ type: 'turn-end', exitCode: 0 })).toEqual({ status: 'idle' });
  });

  it('previews what Claude last said, never a tool call', () => {
    const said = { type: 'assistant', message: { content: [{ type: 'text', text: '\nLooking at the  tests now.\nMore.' }] } };
    expect(statusForChatEvent(said, 'Thinking')).toEqual({ status: 'working', message: 'Looking at the tests now.' });
    const tool = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls -la' } }] } };
    expect(statusForChatEvent(tool, 'Looking at the tests now.')).toEqual({ status: 'working', message: 'Looking at the tests now.' });
    expect(statusForChatEvent(tool)).toEqual({ status: 'working', message: 'Thinking' });
    expect(statusForChatEvent({ type: 'turn-end', exitCode: 0 }, 'All green.')).toEqual({ status: 'idle', message: 'All green.' });
    expect(statusForChatEvent({ type: 'turn-end', exitCode: 130 }, 'Thinking')).toEqual({ status: 'idle' });
    const long = { type: 'assistant', message: { content: [{ type: 'text', text: 'a'.repeat(300) }] } };
    expect(statusForChatEvent(long)?.message).toHaveLength(120);
  });

  it('rests once Claude answers, and works again when a live turn takes in a message', () => {
    expect(statusForChatEvent({ type: 'result', result: 'Asked; waiting on it.' }, 'Asked; waiting on it.')).toEqual({ status: 'idle', message: 'Asked; waiting on it.' });
    expect(statusForChatEvent({ type: 'result' }, 'Thinking')).toEqual({ status: 'idle' });
    expect(statusForChatEvent({ type: 'user', isReplay: true, message: { role: 'user', content: 'are you there?' } })).toEqual({ status: 'working', message: 'Thinking' });
    // A tool result, and a transcript's own user line, are not a new message.
    expect(statusForChatEvent({ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } })).toBeNull();
    expect(statusForChatEvent({ type: 'user', message: { content: 'old prompt' } })).toBeNull();
  });

  it("needs the person while a turn waits on an approval, and works again once it's answered", () => {
    expect(statusForChatEvent({ type: 'permission-request', id: 'p1', title: 'Post comment "hi" on PR 1', command: 'gh pr comment 1 --body hi' }))
      .toEqual({ status: 'waiting', waitingReason: 'approval', message: 'Asks: Post comment "hi" on PR 1' });
    expect(statusForChatEvent({ type: 'permission-request', id: 'p1' })).toEqual({ status: 'waiting', waitingReason: 'approval', message: 'Asks before running something' });
    expect(statusForChatEvent({ type: 'permission-answer', id: 'p1', allow: false, by: 'timeout', waiting: 0 })).toEqual({ status: 'working', message: 'Thinking' });
    // Another of the turn's requests still waits: the session still needs the person.
    expect(statusForChatEvent({ type: 'permission-answer', id: 'p1', allow: true, by: 'person', waiting: 1 }, 'Asks: Run npm test'))
      .toEqual({ status: 'waiting', waitingReason: 'approval', message: 'Asks before running something' });
  });

  it("needs the person while a Codex question waits, and keeps waiting through the transcript's own tool call", () => {
    expect(statusForChatEvent({ type: 'question-request', id: 'q1', questions: [{ id: 'color', question: 'Which color?' }] }))
      .toEqual({ status: 'waiting', waitingReason: 'user_input', message: 'Asks you: Which color?' });
    expect(statusForChatEvent({ type: 'question-request', id: 'q1', questions: [] })).toEqual({ status: 'waiting', waitingReason: 'user_input', message: 'Asks you a question' });
    // Another of the turn's questions still waits: the session still needs the person.
    expect(statusForChatEvent({ type: 'question-answer', id: 'q1', by: 'person', waiting: 1 }))
      .toEqual({ status: 'waiting', waitingReason: 'user_input', message: 'Asks you a question' });
    // The synthetic AskUserQuestion the answer adds to the transcript (agent/codex-events.js) says nothing of the status.
    const toolUse = { type: 'assistant', statusQuiet: true, message: { content: [{ type: 'tool_use', name: 'AskUserQuestion', input: {} }] } };
    expect(statusForChatEvent(toolUse)).toBeNull();
    expect(statusForChatEvent({ type: 'user', statusQuiet: true, message: { content: [{ type: 'tool_result', tool_use_id: 'codex-question-q1', content: 'ok' }] } })).toBeNull();
    expect(statusForChatEvent({ type: 'question-answer', id: 'q2', by: 'person', waiting: 0 })).toEqual({ status: 'working', message: 'Thinking' });
  });

  it('works again when a background task\'s end wakes Claude after its answer, before it says anything', () => {
    const notification = { type: 'system', subtype: 'task_notification', task_id: 'b1', tool_use_id: 'toolu_1', status: 'completed' };
    expect(statusForChatEvent(notification, 'Asked; waiting on it.')).toEqual({ status: 'working', message: 'Asked; waiting on it.' });
    expect(statusForChatEvent({ type: 'system', subtype: 'init', session_id: 's1' })).toEqual({ status: 'working', message: 'Thinking' });
    expect(statusForChatEvent({ type: 'system', subtype: 'background_tasks_changed', tasks: [] })).toBeNull();
    expect(statusForChatEvent({ type: 'system', subtype: 'task_started', task_id: 'b1' })).toBeNull();
  });

  it('leaves the status alone for everything else', () => {
    expect(statusForChatEvent({ type: 'assistant', message: { content: [{ type: 'text', text: '  ' }] } })).toBeNull();
    expect(statusForChatEvent({ type: 'stream_event', event: {} })).toBeNull();
    expect(statusForChatEvent(null)).toBeNull();
  });
});

describe('sessionTitleOf', () => {
  it('takes a turn-end\'s title or a session-title frame\'s, and nothing from any other event', () => {
    expect(sessionTitleOf({ type: 'turn-end', exitCode: 0, title: 'Login rate limiting' })).toBe('Login rate limiting');
    expect(sessionTitleOf({ type: 'turn-end', exitCode: 0 })).toBeNull();
    // The title the box generates where Claude names no session (Bedrock).
    expect(sessionTitleOf({ type: 'session-title', title: 'Fix SSO dashboard redirect loop', source: 'generated' })).toBe('Fix SSO dashboard redirect loop');
    expect(sessionTitleOf({ type: 'session-title', title: '  \n ' })).toBeNull();
    expect(sessionTitleOf({ type: 'session-title' })).toBeNull();
    expect(sessionTitleOf({ type: 'assistant', title: 'Not a title' })).toBeNull();
    expect(sessionTitleOf({ type: 'turn-end', title: 42 })).toBeNull();
    expect(sessionTitleOf(null)).toBeNull();
  });

  it('keeps one plain line: no control or direction characters, no blanks', () => {
    expect(sessionTitleOf({ type: 'turn-end', title: '  Auth\n\tfix\u0007  ' })).toBe('Auth fix');
    expect(sessionTitleOf({ type: 'turn-end', title: 'evil\u202egnp.exe' })).toBe('evilgnp.exe');
    expect(sessionTitleOf({ type: 'turn-end', title: ' \u200b\n ' })).toBeNull();
  });

  it('cuts a long one to the sidebar\'s length without splitting a character', () => {
    const cut = sessionTitleOf({ type: 'turn-end', title: '🦊'.repeat(200) });
    expect(Array.from(cut!)).toHaveLength(SESSION_TITLE_MAX);
    expect(cut!.endsWith('🦊…')).toBe(true);
    expect(sessionTitleOf({ type: 'turn-end', title: 'a'.repeat(SESSION_TITLE_MAX) })).toBe('a'.repeat(SESSION_TITLE_MAX));
  });
});

describe('saveSessionTitle', () => {
  const at = new Date('2026-11-02T20:00:00Z');
  it("writes the project's own workstream, only when the title changed, and never over a person's rename", async () => {
    await saveSessionTitle('p1', 'w1', 'Auth fix', at);
    expect(db.workstreamUpdateMany).toHaveBeenCalledWith({
      where: {
        id: 'w1', projectId: 'p1',
        AND: [
          { OR: [{ sessionTitle: null }, { sessionTitle: { not: 'Auth fix' } }] },
          { OR: [{ sessionTitleSource: null }, { sessionTitleSource: { not: 'person' } }] },
        ],
      },
      data: { sessionTitle: 'Auth fix', sessionTitleAt: at, sessionTitleSource: 'claude' },
    });
  });

  it('says whether it wrote, so only a new title becomes the session.titled event', async () => {
    db.workstreamUpdateMany.mockResolvedValueOnce({ count: 1 });
    await expect(saveSessionTitle('p1', 'w1', 'Auth fix', at)).resolves.toBe(true);
    db.workstreamUpdateMany.mockResolvedValueOnce({ count: 0 });
    await expect(saveSessionTitle('p1', 'w1', 'Auth fix', at)).resolves.toBe(false);
  });

  it("records a person's rename, cleaned and cut as Claude's titles are, and nothing for a blank one", async () => {
    db.workstreamUpdateMany.mockClear();
    expect(await renameSessionFor('p1', 'w1', '  Ship\nthe fix  ', at)).toEqual({ title: 'Ship the fix', titleAt: at.toISOString() });
    expect(db.workstreamUpdateMany).toHaveBeenCalledWith({
      where: { id: 'w1', projectId: 'p1' },
      data: { sessionTitle: 'Ship the fix', sessionTitleAt: at, sessionTitleSource: 'person' },
    });
    expect(await renameSessionFor('p1', 'w1', '   ', at)).toBeNull();
    expect(await renameSessionFor('p1', 'w1', 7, at)).toBeNull();
  });
});

describe('chatContextActions', () => {
  it('offers the context actions, and never in an ask chat', () => {
    expect(chatContextActions([CHAT_RUNNER_CAPABILITY, CHAT_CONTEXT_CAPABILITY], false)).toBe('ready');
    expect(chatContextActions([CHAT_CONTEXT_CAPABILITY], true)).toBeNull();
  });

  it('says an older runner needs an update instead of hiding the actions', () => {
    expect(chatContextActions([CHAT_RUNNER_CAPABILITY], false)).toBe('update');
  });
});

describe('chatContextAction', () => {
  it('takes clear, compact and resume only', () => {
    expect(['clear', 'compact', 'resume', 'reset', '', null].map(chatContextAction)).toEqual(['clear', 'compact', 'resume', null, null, null]);
  });
});

describe('chatContextRefusals', () => {
  it('offers Codex actions only on a box with native controls', () => {
    expect(chatContextRefusals('codex', 'codex', ['chat-codex-v2']).compact).toContain('Update');
    expect(chatContextRefusals('codex', 'codex', ['chat-codex-context-v1'])).toEqual({});
  });
  it('lets a Claude chat on its own models do everything', () => {
    expect(chatContextRefusals('claude', null)).toEqual({});
  });
  it('does not compact a chat on another backend, but clears and resumes it', () => {
    const r = chatContextRefusals('claude', 'fireworks');
    expect(Object.keys(r)).toEqual(['compact']);
  });
  it('refuses all three for another engine, with why', () => {
    const r = chatContextRefusals('pi', null);
    expect(Object.keys(r).sort()).toEqual(['clear', 'compact', 'resume']);
    expect(r.compact).toMatch(/can't do this/);
  });
});

describe('chatRpcFailure: the context actions', () => {
  it('answers each refusal as a 409 the browser can show', () => {
    for (const [message, code] of [['chat-busy: a turn is running', 'chat-busy'], ['resume-gone: a message started a new session', 'resume-gone'], ['nothing-to-compact: no context', 'nothing-to-compact']]) {
      const r = chatRpcFailure(message);
      expect(r.status).toBe(409);
      expect(r.body.code).toBe(code);
    }
  });
});

describe('chatRpcFailure', () => {
  it('names an old agent and a checkout still running, and passes anything else on', () => {
    expect(chatRpcFailure('Unknown command: chat-send')).toMatchObject({ status: 409, body: { code: 'runner-missing' } });
    expect(chatRpcFailure('checkout-pending: the repository is still being checked out')).toMatchObject({ status: 409, body: { code: 'checkout-pending' } });
    expect(chatRpcFailure('chat-clearing: this chat is being stopped')).toMatchObject({ status: 409, body: { code: 'chat-clearing' } });
    expect(chatRpcFailure('chat-stopped: the chat was stopped before this message went in')).toMatchObject({ status: 409, body: { code: 'chat-stopped' } });
    expect(chatRpcFailure("thread-too-long: this chat's Codex thread is larger than Bedrock takes in one request")).toEqual({ status: 409, body: { error: "This chat's Codex thread is larger than Bedrock takes in one request; clear the chat to send to it again", code: 'thread-too-long' } });
    expect(chatRpcFailure('mode-refused: the chat runner only runs dontAsk')).toMatchObject({ status: 409, body: { code: 'mode-refused' } });
    expect(chatRpcFailure('mode-refused: the chat runner only runs dontAsk').status).not.toBe(502);
    expect(chatRpcFailure('image-refused: image 1 is not a PNG, JPEG, GIF or WebP')).toEqual({ status: 400, body: { error: 'image 1 is not a PNG, JPEG, GIF or WebP', code: 'bad-image' } });
    expect(chatRpcFailure('cwd must be absolute')).toEqual({ status: 502, body: { error: 'cwd must be absolute' } });
  });

  it("names the queue edit's refusals with their codes, so the composer can take them as its quiet cancel", () => {
    expect(chatRpcFailure('taken: the turn has this message, or it is gone')).toEqual({ status: 409, body: { error: 'the turn has this message, or it is gone', code: 'taken' } });
    expect(chatRpcFailure('gone: no queued message carries this send id')).toEqual({ status: 409, body: { error: 'no queued message carries this send id', code: 'gone' } });
  });
});

describe('chatPushRoute: the fan-out of a chat push, per status socket', () => {
  it("sends the owner everything, and a collaborator everything but the owner's seat spend", () => {
    const spend = { type: 'plan-usage', spend: { usedMinor: 1, limitMinor: 2 } };
    expect(chatPushRoute(spend, 'alice', 'alice')).toBe('owner');
    expect(chatPushRoute(spend, 'alice', 'bob')).toBe('none');
    expect(chatPushRoute({ type: 'assistant' }, 'alice', 'bob')).toBe('share');
    expect(chatPushRoute({ type: 'assistant' }, 'alice', 'alice')).toBe('owner');
  });
});

describe('ownerOnlyChatEvent', () => {
  it("keeps the box owner's seat spend from collaborators, and nothing else", () => {
    expect(ownerOnlyChatEvent({ type: 'plan-usage', spend: { usedMinor: 1, limitMinor: 2 } })).toBe(true);
    expect(ownerOnlyChatEvent({ type: 'rate_limit_event', rate_limit_info: {} })).toBe(false);
    expect(ownerOnlyChatEvent({ type: 'assistant' })).toBe(false);
    expect(ownerOnlyChatEvent(null)).toBe(false);
    expect(ownerOnlyChatEvent('plan-usage')).toBe(false);
  });
});

describe('mayReceiveChat', () => {
  const viewer = (unixUsername: string, sharedProjectIds: string[] = []) => ({ unixUsername, sharedProjectIds: new Set(sharedProjectIds) });

  it("a joined member gets their one chat's frames, never the project's other chats'", () => {
    // By the workstream's id, never its name (Devin, #2690).
    const sammy = { unixUsername: 'sammy', sharedProjectIds: new Set<string>(), memberChats: new Set(['p-proj\nws-checkout']) };
    expect(mayReceiveChat({ owner: 'alice-smith', projectId: 'p-proj', workstreamId: 'ws-checkout' }, sammy)).toBe(true);
    expect(mayReceiveChat({ owner: 'alice-smith', projectId: 'p-proj', workstreamId: 'ws-main' }, sammy)).toBe(false);
    expect(mayReceiveChat({ owner: 'alice-smith', projectId: 'p-other', workstreamId: 'ws-checkout' }, sammy)).toBe(false);
    expect(mayReceiveChat({ owner: 'alice-smith', projectId: 'p-proj', workstreamId: null }, sammy)).toBe(false);
  });
  const proj = { owner: 'alice-smith', projectId: 'p-proj' };
  const other = { owner: 'alice-smith', projectId: 'p-other' };

  it('a user whose name prefixes the owner\'s gets nothing, though the status pill prefix matches', () => {
    const session = sessionName('alice-smith', 'proj', 'agent');
    expect(session).toBe('alice-smith-proj-agent');
    expect(sessionBelongsToUser(session, 'alice')).toBe(true);
    expect(mayReceiveChat(proj, viewer('alice'))).toBe(false);
  });

  it('the owner gets every one of their chats, by exact name', () => {
    expect(mayReceiveChat(proj, viewer('alice-smith'))).toBe(true);
    expect(mayReceiveChat(other, viewer('alice-smith'))).toBe(true);
    expect(mayReceiveChat({ owner: 'alice', projectId: 'p-a' }, viewer('alice-smith'))).toBe(false);
  });

  it('a user shared on one of alice-smith\'s projects gets that project\'s frames and none of her others', () => {
    const bob = viewer('bob', ['p-proj']);
    expect(mayReceiveChat(proj, bob)).toBe(true);
    expect(mayReceiveChat(other, bob)).toBe(false);
    expect(mayReceiveChat(other, viewer('carol'))).toBe(false);
  });

  it('compares the raw unix username, so a dotted owner is not a different user with an underscore', () => {
    expect(mayReceiveChat({ owner: 'jane.doe', projectId: 'p' }, viewer('jane.doe'))).toBe(true);
    // jane_doe and jane.doe are different accounts: tmuxSafeName would fold them together.
    expect(mayReceiveChat({ owner: 'jane.doe', projectId: 'p' }, viewer('jane_doe'))).toBe(false);
    expect(mayReceiveChat({ owner: 'jane.doe', projectId: 'p' }, viewer('bob', ['p']))).toBe(true);
  });
});

describe('reconcileChatStatus', () => {
  it('settles a chat-runner session stuck working, and leaves others alone', () => {
    setStatus('recon-stuck-agent', 'working', { source: CHAT_STATUS_SOURCE }, undefined, null);
    reconcileChatStatus('recon-stuck-agent', null);
    expect(getStatus('recon-stuck-agent').status).toBe('idle');

    // A pane turn (not chat-runner) is not the chat's to settle.
    setStatus('recon-pane-agent', 'working', { source: 'claude' }, undefined, null);
    reconcileChatStatus('recon-pane-agent', null);
    expect(getStatus('recon-pane-agent').status).toBe('working');
  });

  it("settling the chat leaves the session working while a desktop thread in its checkout works (services/sessionTurns.ts)", () => {
    settleTurnPost(statusKey(null, 'recon-desk-agent'), { status: 'working', source: 't3:claude', threadId: 'T1' });
    setStatus('recon-desk-agent', 'working', { source: CHAT_STATUS_SOURCE }, undefined, null);
    reconcileChatStatus('recon-desk-agent', null);
    expect(getStatus('recon-desk-agent')).toMatchObject({ status: 'working', source: 't3:claude' });
  });
});

describe('chatStatusSource', () => {
  it('attributes working time to the engine where it has a registered source', () => {
    expect(chatStatusSource('codex')).toBe('chat-runner:codex');
    expect(chatStatusSource('pi')).toBe('chat-runner:pi');
    for (const e of ['claude', 'cursor', 'devin', undefined, null, 7, '']) expect(chatStatusSource(e), String(e)).toBe(CHAT_STATUS_SOURCE);
    expect(isChatStatusSource('chat-runner')).toBe(true);
    expect(isChatStatusSource('chat-runner:codex')).toBe(true);
    expect(isChatStatusSource('chat-runnerx')).toBe(false);
    expect(isChatStatusSource('claude')).toBe(false);
  });

  it("settles a Codex chat stuck working and keeps its source, so the time it settles still books as Codex's", () => {
    setStatus('recon-codex-agent', 'working', { source: 'chat-runner:codex' }, undefined, null);
    reconcileChatStatus('recon-codex-agent', null);
    expect(getStatus('recon-codex-agent')).toMatchObject({ status: 'idle', source: 'chat-runner:codex' });
    setStatus('sweep-codex-agent', 'working', { source: 'chat-runner:codex' }, undefined, null);
    sweepStaleChatStatus(Date.now() + 10 * 60_000);
    expect(getStatus('sweep-codex-agent')).toMatchObject({ status: 'idle', source: 'chat-runner:codex' });
  });
});

describe('sweepStaleChatStatus', () => {
  it('idles a session left waiting on an approval only past the approval timeout, and a reconcile idles it at once', () => {
    setStatus('sweep-approval-agent', 'waiting', { source: CHAT_STATUS_SOURCE, waitingReason: 'approval' }, undefined, null);
    const at = getStatus('sweep-approval-agent').updatedAt.getTime();
    // Past the working window, inside the 15 minutes a request may wait: held.
    sweepStaleChatStatus(at + 5 * 60_000);
    expect(getStatus('sweep-approval-agent').status).toBe('waiting');
    sweepStaleChatStatus(at + 17 * 60_000);
    expect(getStatus('sweep-approval-agent').status).toBe('idle');
    setStatus('reconcile-approval-agent', 'waiting', { source: CHAT_STATUS_SOURCE, waitingReason: 'approval' }, undefined, null);
    reconcileChatStatus('reconcile-approval-agent', null);
    expect(getStatus('reconcile-approval-agent').status).toBe('idle');
  });

  it('idles a chat-runner session left working past the window, not a fresh one', () => {
    setStatus('sweep-stale-agent', 'working', { source: CHAT_STATUS_SOURCE }, undefined, null);
    setStatus('sweep-fresh-agent', 'working', { source: CHAT_STATUS_SOURCE }, undefined, null);
    // Ten minutes on, the stale one is swept; re-stamped now, the fresh one holds.
    const future = Date.now() + 10 * 60_000;
    setStatus('sweep-fresh-agent', 'working', { source: CHAT_STATUS_SOURCE }, undefined, null);
    const freshAt = getStatus('sweep-fresh-agent').updatedAt.getTime();
    const swept = sweepStaleChatStatus(freshAt + 1);
    expect(getStatus('sweep-fresh-agent').status).toBe('working');
    expect(swept).toBeGreaterThanOrEqual(0);
    expect(sweepStaleChatStatus(future)).toBeGreaterThanOrEqual(0);
    expect(getStatus('sweep-stale-agent').status).toBe('idle');
    expect(getStatus('sweep-fresh-agent').status).toBe('idle');
  });
});

describe('chatTargetError', () => {
  const ok = { isChatProvider: true, instanceId: 'box-1', setupStatus: 'ready', connected: true, capabilities: ['chat-runner-v1'] };

  it('serves a ready chat on a connected box with the runner', () => {
    expect(chatTargetError(ok)).toBeNull();
    expect(chatTargetError({ ...ok, setupStatus: 'none' })).toBeNull();
  });

  it('refuses a terminal project', () => {
    expect(chatTargetError({ ...ok, isChatProvider: false })?.body).toMatchObject({ code: 'not-a-chat' });
  });

  it('refuses a project with no box: it would accept a send and drop every frame', () => {
    expect(chatTargetError({ ...ok, instanceId: null })?.status).toBe(409);
    expect(chatTargetError({ ...ok, instanceId: null })?.body).toMatchObject({ code: 'no-box' });
  });

  it('holds a chat while the project is still setting up', () => {
    expect(chatTargetError({ ...ok, setupStatus: 'cloning' })?.body).toMatchObject({ code: 'setup' });
  });

  it('503s an offline box agent, and flags an agent without the runner', () => {
    expect(chatTargetError({ ...ok, connected: false })?.status).toBe(503);
    expect(chatTargetError({ ...ok, capabilities: [] })?.body).toMatchObject({ code: 'runner-missing' });
  });
});

describe('chatHistoryFromStore', () => {
  const ok = { isChatProvider: true, instanceId: 'box-1', setupStatus: 'ready', connected: true, capabilities: ['chat-runner-v1'] };

  it('reads the store for an offline box and for a project whose box is gone', () => {
    expect(chatHistoryFromStore(chatTargetError({ ...ok, connected: false })!)).toBe(true);
    expect(chatHistoryFromStore(chatTargetError({ ...ok, instanceId: null })!)).toBe(true);
  });

  it('keeps every other refusal', () => {
    expect(chatHistoryFromStore(chatTargetError({ ...ok, isChatProvider: false })!)).toBe(false);
    expect(chatHistoryFromStore(chatTargetError({ ...ok, setupStatus: 'cloning' })!)).toBe(false);
    expect(chatHistoryFromStore(chatTargetError({ ...ok, capabilities: [] })!)).toBe(false);
    expect(chatHistoryFromStore({ status: 404, body: { error: 'Project not found' } })).toBe(false);
  });
});

describe('clearChatsOnBox', () => {
  it('clears each workstream\'s chat by its id and reports it by its name', async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const send = async (type: string, payload: Record<string, unknown>) => {
      calls.push([type, payload]);
      return payload.chatKey === 'p1--w1' ? { cleared: 2, stopped: true } : { cleared: 0, stopped: false };
    };
    expect(await clearChatsOnBox(send, 'p1', [{ id: 'w1', name: 'main' }, { id: 'w2', name: 'tui' }])).toEqual([
      { workstream: 'main', cleared: 2, stopped: true },
      { workstream: 'tui', cleared: 0, stopped: false },
    ]);
    expect(calls).toEqual([['chat-clear', { chatKey: 'p1--w1' }], ['chat-clear', { chatKey: 'p1--w2' }]]);
  });

  it('reports an old agent, an offline box and other failures instead of throwing', async () => {
    const send = async (_t: string, payload: Record<string, unknown>) => {
      if (payload.chatKey === 'p1--a') throw new Error('Unknown command: chat-clear');
      if (payload.chatKey === 'p1--b') throw new Error('Box agent not connected');
      throw new Error('boom');
    };
    expect(await clearChatsOnBox(send, 'p1', [{ id: 'a', name: 'a' }, { id: 'b', name: 'b' }, { id: 'c', name: 'c' }])).toEqual([
      { workstream: 'a', skipped: 'runner-missing' },
      { workstream: 'b', skipped: 'offline' },
      { workstream: 'c', error: 'boom' },
    ]);
  });
});

describe('chatRequireCheckout', () => {
  it('waits for a checkout only while the repo is set; start-empty clears it', () => {
    expect(chatRequireCheckout({ repoUrl: 'https://github.com/o/r' })).toBe(true);
    expect(chatRequireCheckout({ repoUrl: null })).toBe(false);
  });
});

describe('resumeSessionId', () => {
  it('resumes a session id, and nothing that is not one', () => {
    expect(resumeSessionId('5109190e-c0d2-4f72-9c15-3c4c57fb126c')).toBe('5109190e-c0d2-4f72-9c15-3c4c57fb126c');
    expect(resumeSessionId('x; rm -rf ~')).toBeNull();
    expect(resumeSessionId(null)).toBeNull();
    expect(resumeSessionId('short')).toBeNull();
  });
});

describe('paneProbeKind', () => {
  it('names a miss, a Claude, a shell, and anything else separately', () => {
    expect(paneProbeKind(null)).toBe('unknown');
    expect(paneProbeKind('')).toBe('unknown');
    expect(paneProbeKind('   ')).toBe('unknown');
    expect(paneProbeKind('claude')).toBe('claude');
    expect(paneProbeKind('claude --resume abc')).toBe('claude');
    expect(paneProbeKind('-zsh')).toBe('shell');
    expect(paneProbeKind('/bin/bash')).toBe('shell');
    expect(paneProbeKind('vim')).toBe('other');
    expect(paneProbeKind('node server.js')).toBe('other');
  });
});

describe('paneStillHolds', () => {
  it('a live Claude holds the pane, and a dead pane whose name is still claude does not', () => {
    expect(paneStillHolds('claude')).toBe(true);
    expect(paneStillHolds({ cmd: 'claude', dead: false })).toBe(true);
    expect(paneStillHolds({ cmd: 'claude', dead: true })).toBe(false);
    expect(probeFromForeground({ cmd: 'claude', dead: true })).toBe('shell');
    expect(probeFromForeground({ cmd: 'claude', dead: false })).toBe('claude');
    expect(probeFromForeground({ cmd: 'zsh', dead: false })).toBe('shell');
    expect(probeFromForeground(null)).toBe('unknown');
  });
});

describe('historyTerminalHolds', () => {
  it('reports a live Claude, clears only on a shell or a dead pane, and omits a miss', () => {
    expect(historyTerminalHolds({ cmd: 'claude', dead: false })).toBe(true);
    expect(historyTerminalHolds('claude')).toBe(true);
    expect(historyTerminalHolds('zsh')).toBe(false);
    expect(historyTerminalHolds({ cmd: 'claude', dead: true })).toBe(false);
    // A failed or empty probe is not Claude having left.
    expect(historyTerminalHolds(null)).toBeUndefined();
    expect(historyTerminalHolds({ cmd: null, dead: false })).toBeUndefined();
    expect(historyTerminalHolds({ cmd: '', dead: false })).toBeUndefined();
    expect(historyTerminalHolds('vim')).toBeUndefined();
  });
});

describe('terminalHoldsChat', () => {
  it('is a Claude in the foreground, by path or with arguments', () => {
    expect(terminalHoldsChat('claude')).toBe(true);
    expect(terminalHoldsChat('/home/u/.local/bin/claude --resume abc')).toBe(true);
    expect(terminalHoldsChat('claude --resume 5109190e')).toBe(true);
  });
  it('is not a shell, a dev server or an empty pane', () => {
    expect(terminalHoldsChat('zsh')).toBe(false);
    expect(terminalHoldsChat('node server.js')).toBe(false);
    expect(terminalHoldsChat('claude-runner-helper')).toBe(false);
    expect(terminalHoldsChat('')).toBe(false);
    expect(terminalHoldsChat(null)).toBe(false);
  });
  it('is a Codex by name, or the npm launcher tmux reports as node', () => {
    expect(terminalHoldsChat('codex', 'codex')).toBe(true);
    expect(terminalHoldsChat('/usr/local/bin/codex resume abcd1234', 'codex')).toBe(true);
    // The npm install's launcher: tmux names the Node process, which the probe
    // resolves to its command line (agent/tmux-args.js isNodeProcess). The old
    // predicate compared only the first word, so these were misses.
    const npm = 'node /usr/local/lib/node_modules/@openai/codex/bin/codex.js resume abcd1234 --no-daemon';
    // The old predicate was `first word's basename === 'codex'`, so the npm
    // launch was a miss: this line is the regression it left.
    expect(npm.trim().split(/\s+/)[0].split('/').pop()).toBe('node');
    expect(terminalHoldsChat(npm, 'codex')).toBe(true);
    expect(terminalHoldsChat('node /usr/local/bin/codex resume abcd1234', 'codex')).toBe(true);
    // An arbitrary Node job stays other: a dev server is not Codex.
    expect(terminalHoldsChat('node server.js', 'codex')).toBe(false);
    expect(terminalHoldsChat('node /opt/app/index.js --port 3000', 'codex')).toBe(false);
    expect(terminalHoldsChat('node /usr/local/bin/codex-lint', 'codex')).toBe(false);
    expect(terminalHoldsChat('python codex.py', 'codex')).toBe(false);
  });
  it('classifies on the entry script, not on a Node job\'s arguments that name codex', () => {
    // Devin on #2270: scanning every argument read a dev server as Codex, so
    // Send was refused and Return to chat typed /exit into it.
    expect(terminalHoldsChat('node server.js --provider codex', 'codex')).toBe(false);
    expect(terminalHoldsChat('node app.js --codex /usr/local/bin/codex', 'codex')).toBe(false);
    expect(terminalHoldsChat('node app.js --launcher /usr/local/lib/node_modules/@openai/codex/bin/codex.js', 'codex')).toBe(false);
    // Node's own options before the script are skipped, their values too, and
    // the entry script still decides.
    expect(terminalHoldsChat('node --require ./hook.js /usr/local/lib/node_modules/@openai/codex/bin/codex.js resume abcd1234', 'codex')).toBe(true);
    expect(terminalHoldsChat('node --inspect server.js --provider codex', 'codex')).toBe(false);
    // A box that classified the Node foreground itself (PaneForeground.codex)
    // is answered from that classification, over the command line.
    expect(paneStillHolds({ cmd: 'node server.js --provider codex', dead: false, codex: false }, 'codex')).toBe(false);
    expect(paneStillHolds({ cmd: 'node /opt/app/index.js', dead: false, codex: true }, 'codex')).toBe(true);
    expect(probeFromForeground({ cmd: 'node /opt/app/index.js', dead: false, codex: false }, 'codex')).toBe('other');
    expect(probeFromForeground({ cmd: 'node /opt/app/index.js', dead: false, codex: true }, 'codex')).toBe('codex');
    // The classification is the Codex engine's alone; Claude reads the line.
    expect(paneStillHolds({ cmd: 'claude', dead: false, codex: true }, 'claude')).toBe(true);
  });
});

describe('resumeDecision', () => {
  it('types the resume command only into an idle shell prompt', () => {
    expect(resumeDecision('zsh')).toBe('type');
    expect(resumeDecision('-bash')).toBe('type');
    expect(resumeDecision('-zsh')).toBe('type');
    expect(resumeDecision('/bin/bash')).toBe('type');
    expect(resumeDecision('fish')).toBe('type');
    expect(isIdleShell('zsh')).toBe(true);
  });

  it('does not type into a program that merely is not an agent', () => {
    for (const fg of ['vim', 'htop', 'ssh', 'less', 'npm', '/usr/bin/vim', 'sudo']) {
      expect(resumeDecision(fg)).toBe('pane-busy');
      expect(isIdleShell(fg)).toBe(false);
    }
  });

  it('never types into a failed or empty probe: unknown is not idle', () => {
    expect(resumeDecision(null)).toBe('pane-unknown');
    expect(resumeDecision('')).toBe('pane-unknown');
    expect(resumeDecision('   ')).toBe('pane-unknown');
  });

  it('leaves a running agent, a Claude, or a busy pane alone', () => {
    expect(resumeDecision('node server.js')).toBe('pane-busy');
    expect(resumeDecision('python app.py')).toBe('pane-busy');
    expect(resumeDecision('git')).toBe('pane-busy');
    expect(resumeDecision('claude --resume abc')).toBe('claude-open');
    expect(resumeDecision('/home/u/.local/bin/claude')).toBe('claude-open');
  });
});

describe('chatTargetError for a space orchestrator (security review 4498861414)', () => {
  it('refuses its project on the simple UI\'s chat path: its turns come from Slack, through the driver\'s mode checks', () => {
    const ok = { isChatProvider: true, instanceId: 'b1', setupStatus: 'ready', connected: true, capabilities: [CHAT_RUNNER_CAPABILITY] };
    expect(chatTargetError({ ...ok, kind: 'space-orchestrator' })).toMatchObject({ status: 409, body: { code: 'space-orchestrator' } });
    expect(chatTargetError({ ...ok, kind: 'normal' })).toBeNull();
    expect(chatTargetError(ok)).toBeNull();
  });

  it('orchestratorChatRefusal is the one refusal every chat path uses, the new-box continue and the held send included (review 4498955128)', () => {
    expect(orchestratorChatRefusal('space-orchestrator')).toMatchObject({ status: 409, body: { code: 'space-orchestrator' } });
    expect(orchestratorChatRefusal('normal')).toBeNull();
    expect(orchestratorChatRefusal(null)).toBeNull();
  });
});

describe('chatSendRpcPayload', () => {
  it('identifies a Fireworks Claude automation to the box runner', () => {
    const target = {
      chatKey: 'p--w', cwd: '/w', projectId: 'p', workstream: 'run', workstreamId: 'w',
      requireCheckout: false, permissionMode: 'auto', backend: 'fireworks' as const,
      model: 'accounts/fireworks/models/deepseek-v4p1-flash', toolSearch: true,
    };
    const capabilities = ['chat-auto-v1', 'chat-backend-v1'];
    expect(chatSendRpcPayload({ ...target, automationRun: true, automationId: 'auto-1' }, 'brief', capabilities)).toMatchObject({
      automationRun: true, automationId: 'auto-1', permissionMode: 'auto', backend: 'fireworks', toolSearch: true,
    });
    expect(chatSendRpcPayload({ ...target, automationId: 'auto-1' }, 'message', capabilities)).not.toHaveProperty('automationId');
  });

  it('says a Restart\'s continuation is one, for the box to let only its owner start it (Security Agent, #2339)', () => {
    const t = { chatKey: 'p--w', cwd: '/w', projectId: 'p', workstream: 'main-2', workstreamId: 'w', requireCheckout: false, permissionMode: 'dontAsk' };
    expect(chatSendRpcPayload(t, 'hi')).not.toHaveProperty('continuation');
    expect(chatSendRpcPayload({ ...t, handoffFrom: { workstream: 'main', title: null } }, 'hi')).toMatchObject({ continuation: true });
  });

  it('carries box notices only when asked, and only to an agent with chat-box-notice-v1', () => {
    const t = { chatKey: 'p--w', cwd: '/w', projectId: 'p', workstream: 'main', workstreamId: 'w', requireCheckout: false, permissionMode: 'dontAsk' };
    const plain = chatSendRpcPayload(t, 'hi', [CHAT_BOX_NOTICE_CAPABILITY]);
    expect(plain).not.toHaveProperty('boxNotices');
    expect(plain).not.toHaveProperty('notice');
    expect(chatSendRpcPayload(t, 'hi', [CHAT_BOX_NOTICE_CAPABILITY], { boxNotices: true, notice: 'new box' })).toMatchObject({ boxNotices: true, notice: 'new box', text: 'hi' });
    const older = chatSendRpcPayload(t, 'hi', [], { boxNotices: true, notice: 'new box' });
    expect(older).not.toHaveProperty('boxNotices');
    expect(older).not.toHaveProperty('notice');
  });

  it("carries the noQuestions mark of an automatic turn (an ask's completion notice), and nothing else says it", () => {
    const t = { chatKey: 'p--w', cwd: '/w', projectId: 'p', workstream: 'main', workstreamId: 'w', requireCheckout: false, permissionMode: 'dontAsk', engine: 'codex' };
    expect(chatSendRpcPayload(t, 'hi', [], { noQuestions: true })).toMatchObject({ noQuestions: true });
    // Never inferred: a plain agent-written send, or a live one, leaves questions on.
    expect(chatSendRpcPayload(t, 'hi', [])).not.toHaveProperty('noQuestions');
    expect(chatSendRpcPayload(t, 'hi', ['chat-live-v1'], { liveInput: true })).not.toHaveProperty('noQuestions');
  });
  const target = { chatKey: 'p--w1', cwd: '/w/p', projectId: 'p', workstream: 'main', workstreamId: 'w1', requireCheckout: true, permissionMode: 'dontAsk' };

  it('carries the mode the backend decided', () => {
    expect(chatSendRpcPayload(target, 'hi')).toEqual({ ...target, text: 'hi' });
  });

  describe('a space orchestrator turn (chat-guest-v1)', () => {
    const caps = ['chat-runner-v1', 'chat-auto-v1', 'chat-guest-v1'];
    const owner = { profile: 'owner' as const, promptAuthorUserId: 'u-r', ownerUserId: 'u-r', mixed: false, elevated: false };

    it('carries the profile and who wrote the prompt, so the box can refuse an open mode itself', () => {
      expect(chatSendRpcPayload({ ...target, permissionMode: 'auto' }, 'hi', caps, { spaceTurn: owner })).toMatchObject({
        permissionMode: 'auto', profile: 'owner', promptAuthorUserId: 'u-r', ownerUserId: 'u-r', mixed: false, elevated: false,
      });
    });

    it('carries the memory the backend checked, so the box can demote a turn over anything else', () => {
      const checked = [{ path: '.termag/memory/m.md', etag: 'e1' }];
      expect(chatSendRpcPayload({ ...target, permissionMode: 'auto' }, 'hi', caps, { spaceTurn: { ...owner, memoryChecked: checked } })).toMatchObject({ memoryChecked: checked });
      expect(chatSendRpcPayload({ ...target, permissionMode: 'auto' }, 'hi', caps, { spaceTurn: owner })).not.toHaveProperty('memoryChecked');
    });

    it('a guest turn is dontAsk whatever the target says', () => {
      const guest = { ...owner, profile: 'guest' as const, promptAuthorUserId: 'u-editor' };
      expect(chatSendRpcPayload({ ...target, permissionMode: 'auto' }, 'hi', caps, { spaceTurn: guest })).toMatchObject({ permissionMode: 'dontAsk', profile: 'guest' });
    });

    it('never sends brokerMcp for a space turn, guest or the runner\'s own owner turn, while an ordinary send still carries it', () => {
      const mcpCaps = [...caps, 'chat-confined-mcp-v1'];
      const brokerMcp = { connectors: 'owner' as const, broker: 'https://mcp-broker.example.test', allow: ['mcp__slack__slack_read_*'], deny: [] };
      const guest = { ...owner, profile: 'guest' as const, promptAuthorUserId: 'u-editor', mixed: true };
      expect(chatSendRpcPayload({ ...target, permissionMode: 'dontAsk' }, 'hi', mcpCaps, { spaceTurn: guest, brokerMcp })).not.toHaveProperty('brokerMcp');
      expect(chatSendRpcPayload({ ...target, permissionMode: 'auto' }, 'hi', mcpCaps, { spaceTurn: owner, brokerMcp })).not.toHaveProperty('brokerMcp');
      expect(chatSendRpcPayload({ ...target, permissionMode: 'dontAsk' }, 'hi', mcpCaps, { brokerMcp })).toMatchObject({ brokerMcp });
    });

    it('a box without chat-guest-v1 gets no fields and never an open mode', () => {
      const p = chatSendRpcPayload({ ...target, permissionMode: 'auto' }, 'hi', ['chat-runner-v1', 'chat-auto-v1'], { spaceTurn: owner });
      expect(p.permissionMode).toBe('dontAsk');
      expect(p).not.toHaveProperty('profile');
      expect(p).not.toHaveProperty('promptAuthorUserId');
    });
  });

  it("names a Cursor chat's engine, and sends none of Claude's model, backend or effort with it", () => {
    const caps = [CHAT_CURSOR_CAPABILITY, 'chat-effort-v1', 'chat-backend-v1'];
    const cursor = { ...target, engine: 'cursor', model: 'sonnet', backend: 'fireworks', fastModel: 'x' } as Parameters<typeof chatSendRpcPayload>[0];
    const p = chatSendRpcPayload(cursor, 'review it', caps, { effort: 'high' });
    expect(p).toMatchObject({ engine: 'cursor', text: 'review it' });
    for (const k of ['model', 'backend', 'fastModel', 'effort']) expect(p, k).not.toHaveProperty(k);
    // Claude's chat names no engine, and pi's still names none (its engine isn't one a send names yet).
    expect(chatSendRpcPayload({ ...target, engine: 'claude', model: 'sonnet' }, 'hi', caps)).toEqual({ ...target, text: 'hi', model: 'sonnet' });
    expect(chatSendRpcPayload({ ...target, engine: 'pi' }, 'hi', caps)).not.toHaveProperty('engine');
    expect(Object.keys(SENT_CHAT_ENGINES)).toEqual(['codex', 'cursor', 'devin']);
    // Devin's the same way: named, with none of Claude's.
    const devin = chatSendRpcPayload({ ...cursor, engine: 'devin' }, 'review it', [...caps, CHAT_DEVIN_CAPABILITY], { effort: 'high' });
    expect(devin).toMatchObject({ engine: 'devin', text: 'review it' });
    for (const k of ['model', 'backend', 'fastModel', 'effort']) expect(devin, k).not.toHaveProperty(k);
  });

  it("names a Codex chat's engine and sends its own GPT model and effort, never a backend", () => {
    const caps = [CHAT_CODEX_CAPABILITY, 'chat-effort-v1', 'chat-backend-v1'];
    const codex = { ...target, engine: 'codex', model: 'gpt-6.1-sol', backend: 'fireworks', fastModel: 'x' } as Parameters<typeof chatSendRpcPayload>[0];
    const p = chatSendRpcPayload(codex, 'fix it', caps, { effort: 'xhigh' });
    expect(p).toMatchObject({ engine: 'codex', text: 'fix it', model: 'gpt-6.1-sol', effort: 'xhigh' });
    for (const k of ['backend', 'fastModel']) expect(p, k).not.toHaveProperty(k);
    // Codex's default model: none named, so Codex runs its own.
    expect(chatSendRpcPayload({ ...target, engine: 'codex' }, 'hi', caps)).not.toHaveProperty('model');
    // An agent without chat-effort-v1 gets none, as for Claude.
    expect(chatSendRpcPayload(codex, 'hi', [CHAT_CODEX_CAPABILITY], { effort: 'high' })).not.toHaveProperty('effort');
    expect(chatEngineRefusal('codex', [CHAT_RUNNER_CAPABILITY])?.body.code).toBe('engine-missing');
    expect(chatEngineRefusal('codex', [CHAT_CODEX_CAPABILITY])).toBeNull();
    // chat-codex-images-v1: a runner that hands Codex images takes them; an older one needs an update, as for Claude's.
    expect(chatEngineRefusal('codex', [CHAT_CODEX_CAPABILITY], 1)?.body.code).toBe('images-unsupported');
    expect(chatEngineRefusal('codex', [CHAT_CODEX_CAPABILITY, 'chat-codex-images-v1'], 1)).toBeNull();
    expect(chatEngineTakesImages('codex')).toBe(false);
    expect(chatEngineTakesImages('codex', ['chat-codex-images-v1'])).toBe(true);
    expect(chatEngineTakesImages('cursor', ['chat-codex-images-v1'])).toBe(false);
    // A stored chat's box can't say: assume the newest runner, as for Claude.
    expect(chatEngineTakesImagesWhenStored('codex')).toBe(true);
    expect(chatEngineTakesImagesWhenStored(null)).toBe(true);
    expect(chatEngineTakesImagesWhenStored('cursor')).toBe(false);
    expect(chatEngineTakesImagesWhenStored('devin')).toBe(false);
  });

  it('names the project for the turn\'s telemetry resource, and leaves it out when the caller has none', () => {
    expect(chatSendRpcPayload({ ...target, project: 'webapp' }, 'hi')).toMatchObject({ project: 'webapp', workstream: 'main' });
    expect(chatSendRpcPayload({ ...target, project: null }, 'hi')).not.toHaveProperty('project');
  });

  it('names the chat\'s space whose memory the turn loads, or none, only to an agent with space-memory-v1', () => {
    expect(chatSendRpcPayload(target, 'hi', [SPACE_MEMORY_CAPABILITY], { memorySpace: 'team' }).spaceMemory).toEqual({ space: 'team' });
    expect(chatSendRpcPayload(target, 'hi', [], { memorySpace: 'team' }).spaceMemory).toBeUndefined();
    // A chat with no space (or one its box isn't granted) loads nothing: said, so the box doesn't pick its default.
    expect(chatSendRpcPayload(target, 'hi', [SPACE_MEMORY_CAPABILITY], { memorySpace: null }).spaceMemory).toEqual({ space: null });
    expect(chatSendRpcPayload(target, 'hi', [SPACE_MEMORY_CAPABILITY]).spaceMemory).toBeUndefined();
  });

  it('passes a chosen Claude model and omits a missing one', () => {
    expect(chatSendRpcPayload({ ...target, model: 'sonnet' }, 'hi').model).toBe('sonnet');
    expect(chatSendRpcPayload({ ...target, model: null }, 'hi')).not.toHaveProperty('model');
  });

  it('asks for live input only with the flag on and an agent that takes it', () => {
    expect(chatSendRpcPayload(target, 'hi', [CHAT_LIVE_CAPABILITY], { liveInput: true }).liveInput).toBe(true);
    expect(chatSendRpcPayload(target, 'hi', [CHAT_RUNNER_CAPABILITY], { liveInput: true })).not.toHaveProperty('liveInput');
    expect(chatSendRpcPayload(target, 'hi', [CHAT_LIVE_CAPABILITY], { liveInput: false })).not.toHaveProperty('liveInput');
  });

  it('asks for a queue-only send on Claude as on Codex: the later held goal waits for its own turn', () => {
    // Claude's runner honours queueOnly (agent/chat-runner.js takesGoal/takesLive), under chat-live-v1.
    expect(chatSendRpcPayload(target, 'hi', [CHAT_LIVE_CAPABILITY], { queueOnly: true }).queueOnly).toBe(true);
    expect(chatSendRpcPayload(target, 'hi', [CHAT_RUNNER_CAPABILITY], { queueOnly: true })).not.toHaveProperty('queueOnly');
    // Codex keeps its steer capability as the gate.
    expect(chatSendRpcPayload({ ...target, engine: 'codex' }, 'hi', [CHAT_CODEX_CAPABILITY, CHAT_CODEX_STEER], { queueOnly: true }).queueOnly).toBe(true);
    expect(chatSendRpcPayload({ ...target, engine: 'codex' }, 'hi', [CHAT_CODEX_CAPABILITY], { queueOnly: true })).not.toHaveProperty('queueOnly');
    expect(chatSendRpcPayload(target, 'hi', [CHAT_LIVE_CAPABILITY], { queueOnly: false })).not.toHaveProperty('queueOnly');
  });

  it('marks an orchestrator chat only for an agent that takes it', () => {
    expect(chatSendRpcPayload({ ...target, orchestrator: true }, 'hi', [CHAT_ORCHESTRATOR_CAPABILITY]).orchestrator).toBe(true);
    expect(chatSendRpcPayload({ ...target, orchestrator: true }, 'hi', [CHAT_RUNNER_CAPABILITY])).not.toHaveProperty('orchestrator');
    expect(chatSendRpcPayload({ ...target, orchestrator: false }, 'hi', [CHAT_ORCHESTRATOR_CAPABILITY])).not.toHaveProperty('orchestrator');
  });

  it('asks for the session title only with the flag on', () => {
    expect(chatSendRpcPayload(target, 'hi', [CHAT_RUNNER_CAPABILITY], { titles: true }).titles).toBe(true);
    expect(chatSendRpcPayload(target, 'hi', [CHAT_RUNNER_CAPABILITY], { titles: false })).not.toHaveProperty('titles');
    expect(chatSendRpcPayload(target, 'hi')).not.toHaveProperty('titles');
  });

  it('asks for tool-group headings only when the send says so', () => {
    expect(chatSendRpcPayload(target, 'hi', [CHAT_RUNNER_CAPABILITY], { headings: true }).headings).toBe(true);
    expect(chatSendRpcPayload(target, 'hi', [CHAT_RUNNER_CAPABILITY], { headings: false })).not.toHaveProperty('headings');
    expect(chatSendRpcPayload(target, 'hi')).not.toHaveProperty('headings');
  });

  it('carries a checked effort only to an agent with chat-effort-v1', () => {
    expect(chatSendRpcPayload(target, 'hi', ['chat-effort-v1'], { effort: 'xhigh' }).effort).toBe('xhigh');
    expect(chatSendRpcPayload(target, 'hi', [CHAT_RUNNER_CAPABILITY], { effort: 'xhigh' })).not.toHaveProperty('effort');
    expect(chatSendRpcPayload(target, 'hi', ['chat-effort-v1'], { effort: null })).not.toHaveProperty('effort');
  });

  it('asks for the context breakdown only when the route says so (chat-context-breakdown-enabled)', () => {
    expect(chatSendRpcPayload(target, 'hi', [CHAT_RUNNER_CAPABILITY], { contextBreakdown: true }).contextBreakdown).toBe(true);
    expect(chatSendRpcPayload(target, 'hi', [CHAT_RUNNER_CAPABILITY], { contextBreakdown: false })).not.toHaveProperty('contextBreakdown');
    expect(chatSendRpcPayload(target, 'hi')).not.toHaveProperty('contextBreakdown');
  });

  it('asks for the seat\'s monthly spend only when the route says so', () => {
    expect(chatSendRpcPayload(target, 'hi', [CHAT_RUNNER_CAPABILITY], { planSpend: true }).planSpend).toBe(true);
    expect(chatSendRpcPayload(target, 'hi', [CHAT_RUNNER_CAPABILITY], { planSpend: false })).not.toHaveProperty('planSpend');
    expect(chatSendRpcPayload(target, 'hi')).not.toHaveProperty('planSpend');
  });

  it('tells the turn of its Agents panel only when the route says so and the runner announces it, never on a space turn', () => {
    expect(chatSendRpcPayload(target, 'hi', [CHAT_AGENTS_PANEL_CAPABILITY], { agentsPanel: true }).agentsPanel).toBe(true);
    expect(chatSendRpcPayload(target, 'hi', [CHAT_RUNNER_CAPABILITY], { agentsPanel: true })).not.toHaveProperty('agentsPanel');
    expect(chatSendRpcPayload(target, 'hi', [CHAT_AGENTS_PANEL_CAPABILITY], { agentsPanel: false })).not.toHaveProperty('agentsPanel');
    expect(chatSendRpcPayload(target, 'hi', [CHAT_AGENTS_PANEL_CAPABILITY])).not.toHaveProperty('agentsPanel');
    // termag launch only where the route says a launch can start from the chat, and only with the panel's prompt.
    expect(chatSendRpcPayload(target, 'hi', [CHAT_AGENTS_PANEL_CAPABILITY], { agentsPanel: true, agentsLaunch: true }).agentsLaunch).toBe(true);
    expect(chatSendRpcPayload(target, 'hi', [CHAT_AGENTS_PANEL_CAPABILITY], { agentsPanel: true })).not.toHaveProperty('agentsLaunch');
    expect(chatSendRpcPayload(target, 'hi', [CHAT_AGENTS_PANEL_CAPABILITY], { agentsLaunch: true })).not.toHaveProperty('agentsLaunch');
    const spaceTurn = { profile: 'owner', promptAuthorUserId: 'u1', ownerUserId: 'u1', mixed: false, elevated: false } as unknown as SpaceTurnFields;
    expect(chatSendRpcPayload(target, 'hi', [CHAT_AGENTS_PANEL_CAPABILITY], { agentsPanel: true, spaceTurn })).not.toHaveProperty('agentsPanel');
  });

  it('lets the runner heal a session the box no longer has only when the route says so and the runner announces it', () => {
    expect(chatSendRpcPayload(target, 'hi', [CHAT_SESSION_HEAL_CAPABILITY], { healSession: true }).healSession).toBe(true);
    expect(chatSendRpcPayload(target, 'hi', [CHAT_RUNNER_CAPABILITY], { healSession: true })).not.toHaveProperty('healSession');
    expect(chatSendRpcPayload(target, 'hi', [CHAT_SESSION_HEAL_CAPABILITY], { healSession: false })).not.toHaveProperty('healSession');
    expect(chatSendRpcPayload(target, 'hi', [CHAT_SESSION_HEAL_CAPABILITY])).not.toHaveProperty('healSession');
  });

  it('carries checked images only when there are some', () => {
    const images = [{ mediaType: 'image/png', data: 'iVBORw0KGgo=' }];
    expect(chatSendRpcPayload(target, 'look', [], { images }).images).toEqual(images);
    expect(chatSendRpcPayload(target, 'look', [], { images: [] })).not.toHaveProperty('images');
    expect(chatSendRpcPayload(target, 'look')).not.toHaveProperty('images');
  });

  it('sends live only a send that may go live, to an agent that takes it', () => {
    expect(chatSendsLive([CHAT_LIVE_CAPABILITY], true)).toBe(true);
    expect(chatSendsLive([CHAT_LIVE_CAPABILITY], false)).toBe(false);
    expect(chatSendsLive([CHAT_LIVE_CAPABILITY], undefined)).toBe(false);
    expect(chatSendsLive([CHAT_RUNNER_CAPABILITY], true)).toBe(false);
  });

  it('has no way for a request body to choose the mode', () => {
    const body = { text: 'hi', permissionMode: 'bypassPermissions', workstream: 'main' } as const;
    expect(chatSendRpcPayload(target, body.text).permissionMode).toBe('dontAsk');
  });

  it('sends bypassPermissions only to an agent that advertises chat-trust-v1', () => {
    const trusted = { ...target, permissionMode: 'bypassPermissions' };
    expect(permissionModeForAgent('bypassPermissions', [CHAT_RUNNER_CAPABILITY])).toBe('dontAsk');
    expect(permissionModeForAgent('bypassPermissions', [CHAT_RUNNER_CAPABILITY, CHAT_TRUST_CAPABILITY])).toBe('bypassPermissions');
    expect(permissionModeForAgent('dontAsk', [CHAT_TRUST_CAPABILITY])).toBe('dontAsk');
    expect(chatSendRpcPayload(trusted, 'hi', [CHAT_RUNNER_CAPABILITY]).permissionMode).toBe('dontAsk');
    expect(chatSendRpcPayload(trusted, 'hi', [CHAT_RUNNER_CAPABILITY, 'chat-durable-v1']).permissionMode).toBe('dontAsk');
    expect(chatSendRpcPayload(trusted, 'hi', [CHAT_RUNNER_CAPABILITY, CHAT_TRUST_CAPABILITY]).permissionMode).toBe('bypassPermissions');
    expect(chatSendRpcPayload(trusted, 'hi').permissionMode).toBe('dontAsk');
  });
});

describe('chatResumeClaimPayload', () => {
  const target = { chatKey: 'p--w1', cwd: '/w/p', permissionMode: 'bypassPermissions' };

  it('sends the ceiling mode and the checkout, never a session id from the request', () => {
    expect(chatResumeClaimPayload(target, [CHAT_RUNNER_CAPABILITY, CHAT_TRUST_CAPABILITY])).toEqual({
      chatKey: 'p--w1', cwd: '/w/p', permissionMode: 'bypassPermissions',
    });
    expect(chatResumeClaimPayload(target, [CHAT_RUNNER_CAPABILITY]).permissionMode).toBe('dontAsk');
    expect(chatResumeClaimPayload({ ...target, permissionMode: 'dontAsk' }, [CHAT_RUNNER_CAPABILITY, CHAT_TRUST_CAPABILITY]).permissionMode).toBe('dontAsk');
  });

  it('names the project and workstream for the pane\'s telemetry resource, only with a project', () => {
    expect(chatResumeClaimPayload({ ...target, project: 'webapp', workstream: 'feature-x' }, [CHAT_RUNNER_CAPABILITY]))
      .toMatchObject({ project: 'webapp', workstream: 'feature-x' });
    const none = chatResumeClaimPayload({ ...target, workstream: 'feature-x' }, [CHAT_RUNNER_CAPABILITY]);
    expect(none).not.toHaveProperty('project');
    expect(none).not.toHaveProperty('workstream');
  });
});

describe('chat stop scope', () => {
  it('reads only an explicit turn as a turn-only stop', () => {
    expect(chatStopScope('turn')).toBe('turn');
    for (const raw of ['all', undefined, null, 'TURN', 1]) expect(chatStopScope(raw)).toBe('all');
  });

  it('sends a turn-only stop only to an agent with chat-interrupt-v1; an older one gets the whole stop', () => {
    expect(chatStopsTurn([CHAT_RUNNER_CAPABILITY, CHAT_INTERRUPT_CAPABILITY])).toBe(true);
    expect(chatStopsTurn([CHAT_RUNNER_CAPABILITY, CHAT_LIVE_CAPABILITY])).toBe(false);
    expect(chatInterruptRpcPayload('k', [CHAT_INTERRUPT_CAPABILITY], 'turn')).toEqual({ chatKey: 'k', scope: 'turn' });
    expect(chatInterruptRpcPayload('k', [CHAT_INTERRUPT_CAPABILITY], 'all')).toEqual({ chatKey: 'k' });
    expect(chatInterruptRpcPayload('k', [CHAT_LIVE_CAPABILITY], 'turn')).toEqual({ chatKey: 'k' });
  });
});

describe('a Devin chat (chat-devin-v1)', () => {
  it('is an engine a send names: refused on an older agent and with images, no terminal, no images in the composer', () => {
    expect(SENT_CHAT_ENGINES.devin).toEqual({ capability: 'chat-devin-v1', name: 'Devin' });
    expect(chatEngineRefusal('devin', [CHAT_RUNNER_CAPABILITY, CHAT_CURSOR_CAPABILITY])).toMatchObject({ status: 409, body: { code: 'engine-missing', error: expect.stringContaining('Devin') } });
    // Plainly what the box needs, and the one thing that gets it (a review chat's first message shows it, with Retry).
    expect(chatEngineRefusal('devin', [CHAT_RUNNER_CAPABILITY])?.body.error).toBe("This box's agent is too old to run Devin. Stop and start the box to update it, then send again");
    expect(chatEngineRefusal('devin', [CHAT_RUNNER_CAPABILITY, CHAT_DEVIN_CAPABILITY])).toBeNull();
    expect(chatEngineRefusal('devin', [CHAT_DEVIN_CAPABILITY], 1)).toMatchObject({ status: 409, body: { code: 'image-refused' } });
    expect(chatEngineTakesImages('devin')).toBe(false);
    expect(chatTerminalRefusal('devin')).toMatchObject({ status: 409, body: { code: 'engine-no-terminal' } });
  });
  it('the box list names the engines its agent runs, from what it announced', () => {
    expect(chatEnginesOf([CHAT_RUNNER_CAPABILITY])).toEqual([]);
    expect(chatEnginesOf([CHAT_RUNNER_CAPABILITY, CHAT_DEVIN_CAPABILITY])).toEqual(['devin']);
    expect(chatEnginesOf([CHAT_CURSOR_CAPABILITY, CHAT_DEVIN_CAPABILITY, 'chat-pi-v1'])).toEqual(['cursor', 'devin']);
  });
});

describe('chatEngineRefusal', () => {
  it("refuses a Cursor chat's message on a box whose agent can't run Cursor, or with images; nothing for Claude or pi", () => {
    expect(chatEngineRefusal('cursor', [CHAT_RUNNER_CAPABILITY])).toMatchObject({ status: 409, body: { code: 'engine-missing' } });
    expect(chatEngineRefusal('cursor', [CHAT_RUNNER_CAPABILITY, CHAT_CURSOR_CAPABILITY])).toBeNull();
    expect(chatEngineRefusal('cursor', [CHAT_CURSOR_CAPABILITY], 1)).toMatchObject({ status: 409, body: { code: 'image-refused' } });
    for (const engine of ['claude', 'pi', null, undefined]) expect(chatEngineRefusal(engine, [], 2)).toBeNull();
    // The composer offers images only where the engine takes them (GET …/chat imageInput).
    expect(chatEngineTakesImages('cursor')).toBe(false);
    for (const engine of ['claude', 'pi', null]) expect(chatEngineTakesImages(engine)).toBe(true);
  });
});

describe('chatTerminalRefusal (Open in full UI)', () => {
  it("continues only Claude Code's session in the pane; another engine's chat is refused with why", () => {
    for (const engine of ['claude', null, undefined]) expect(chatTerminalRefusal(engine)).toBeNull();
    // pi is a managed Self-hosted chat's engine (providers/registry.ts pi-chat), whose session is no Claude
    // transcript: opening it in Lab would type a Claude resume of it, as reclaim already refuses (engine-no-terminal).
    for (const engine of ['pi', 'cursor', 'devin']) expect(chatTerminalRefusal(engine)).toMatchObject({ status: 409, body: { code: 'engine-no-terminal' } });
  });
});

describe('quietChatFrame: idle compaction\'s turns write no status and push nothing', () => {
  it('the compact turn after a mark is quiet to its end; others, and turns after it, are not', async () => {
    const { expectQuietCompact, quietChatFrame, resetQuietCompactsForTests } = await import('./chatRunner');
    resetQuietCompactsForTests();
    expect(quietChatFrame('p1', 'ws1', 't0', { type: 'turn-start', compact: true }, 0)).toBe(false);
    expectQuietCompact('p1', 'ws1', 0);
    // Another chat's compact, and a turn that isn't a compact, don't claim the mark.
    expect(quietChatFrame('p1', 'ws2', 't1', { type: 'turn-start', compact: true }, 1)).toBe(false);
    expect(quietChatFrame('p1', 'ws1', 't2', { type: 'turn-start' }, 1)).toBe(false);
    expect(quietChatFrame('p1', 'ws1', 't3', { type: 'turn-start', compact: true }, 2)).toBe(true);
    expect(quietChatFrame('p1', 'ws1', 't3', { type: 'assistant', message: {} }, 3)).toBe(true);
    expect(quietChatFrame('p1', 'ws1', 't3', { type: 'turn-end', exitCode: 0 }, 4)).toBe(true);
    expect(quietChatFrame('p1', 'ws1', 't3', { type: 'assistant', message: {} }, 5)).toBe(false);
    // The mark was used: the next compact (the button's) is a normal turn.
    expect(quietChatFrame('p1', 'ws1', 't4', { type: 'turn-start', compact: true }, 6)).toBe(false);
  });

  it('a cancelled or stale mark claims nothing', async () => {
    const { expectQuietCompact, cancelQuietCompact, quietChatFrame, resetQuietCompactsForTests } = await import('./chatRunner');
    resetQuietCompactsForTests();
    expectQuietCompact('p1', 'ws1', 0);
    cancelQuietCompact('p1', 'ws1');
    expect(quietChatFrame('p1', 'ws1', 't1', { type: 'turn-start', compact: true }, 1)).toBe(false);
    expectQuietCompact('p1', 'ws1', 0);
    expect(quietChatFrame('p1', 'ws1', 't2', { type: 'turn-start', compact: true }, 3 * 60_000)).toBe(false);
  });
});

describe('chatHandoffOffer', () => {
  it('offers Hand off with the flag on a chat that can clear: ready, or update on an older agent; never on an ask or another engine', async () => {
    const { chatHandoffOffer } = await import('./chatRunner');
    const caps = ['chat-context-v1', 'chat-handoff-v1'];
    expect(chatHandoffOffer(true, caps, false, 'claude', null)).toBe('ready');
    expect(chatHandoffOffer(true, ['chat-context-v1'], false, 'claude', null)).toBe('update');
    expect(chatHandoffOffer(false, caps, false, 'claude', null)).toBeNull();
    expect(chatHandoffOffer(true, caps, true, 'claude', null)).toBeNull();
    expect(chatHandoffOffer(true, caps, false, 'pi', null)).toBeNull();
    // A collaborator's view: the owner's alone.
    expect(chatHandoffOffer(true, caps, false, 'claude', null, false)).toBeNull();
  });
});

describe('chatRpcFailure for a handoff (Devin, #2322)', () => {
  it('says an empty chat has nothing to hand off, as a conflict, not a gateway error', async () => {
    const { chatRpcFailure } = await import('./chatRunner');
    expect(chatRpcFailure('nothing-to-hand-off: this chat has no context yet')).toEqual({ status: 409, body: { error: 'This chat has no context to hand off yet', code: 'nothing-to-hand-off' } });
    // The shared mapping leaves the runner's engine refusal a 502, which an ask notice retries; the handoff route maps
    // it to 409 itself (Devin, #2322).
    expect(chatRpcFailure('engine-refused: the selected engine has no context in this chat yet').status).toBe(502);
  });
});


describe('chatHandoffModes (Restart)', () => {
  it('is Clear where the engine clears and Restart where the agent can, on Claude or Codex (a pi chat\'s send names no engine)', async () => {
    const { chatHandoffModes, chatHandoffOffer } = await import('./chatRunner');
    const all = ['chat-context-v1', 'chat-handoff-v1', 'chat-handoff-restart-v1'];
    expect(chatHandoffModes(all, 'claude', null)).toEqual(['clear', 'restart']);
    expect(chatHandoffModes(['chat-context-v1', 'chat-handoff-v1'], 'claude', null)).toEqual(['clear']);
    expect(chatHandoffModes(all, 'pi', null)).toEqual([]);
    // Codex clears only on an agent with its context controls; Restart either way.
    expect(chatHandoffModes(all, 'codex', null)).toEqual(['restart']);
    expect(chatHandoffModes(['chat-context-v1'], 'claude', null)).toEqual([]);
    expect(chatHandoffOffer(true, all, false, 'pi', null)).toBeNull();
    expect(chatHandoffOffer(true, ['chat-context-v1', 'chat-handoff-v1'], false, 'pi', null)).toBeNull();
  });
});

describe('backendFields: backendFallback (chat-backend-fallback-v1)', () => {
  it('rides only to a runner that falls back to Claude; an older one gets the backend as before', async () => {
    const { backendFields, CHAT_BACKEND_FALLBACK_CAPABILITY } = await import('./chatRunner');
    const t = { backend: 'fireworks', fastModel: 'f', backendFallback: { model: null } };
    expect(backendFields(t, [CHAT_BACKEND_FALLBACK_CAPABILITY])).toEqual({ backend: 'fireworks', fastModel: 'f', backendFallback: { model: null } });
    expect(backendFields(t, [])).toEqual({ backend: 'fireworks', fastModel: 'f' });
    expect(backendFields({ backend: 'fireworks' }, [CHAT_BACKEND_FALLBACK_CAPABILITY])).not.toHaveProperty('backendFallback');
  });
});
