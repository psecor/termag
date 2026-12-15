import { describe, expect, it } from 'vitest';
import { handoffAction, handoffBody, handoffGroups, handoffRequestOf, handoffShown, handoffSummary } from './handoff';
import { applyEvent, chatStatus, emptyChat, groupTurns, retryMessage } from './sdkChat';

// What the box's runner sends as the write turn's prompt (agent/chat-handoff.js requestPrompt), verbatim.
const REQUEST = "<termag-handoff-request id=\"ho_abcdefgh12\">\nWrite a handoff for the agent that continues this work once this chat's context is cleared. It starts with none of this conversation: only your handoff and the checkout. Write it from what you know now; don't change anything.\nThis turn is only for writing the handoff: you may read files to check something, but don't run commands, edit anything or use other tools.\n\nReply with the handoff only, in Markdown, under these headings:\n## Goal: 1–3 lines\n## State: done, in progress or blocked, with the branch, commit and PR\n## Decisions: each with a one-line why; mark the person's own\n## Open questions: and what each is waiting on\n## Gotchas: traps you found\n## Next steps: what the next agent should do first\n## Refs: files, PRs, tickets, docs\n\nThe person's note for it: Focus on the phone layout\n</termag-handoff-request>";

describe('handoffRequestOf', () => {
  it('reads the runner\'s request and its note; nothing else', () => {
    expect(handoffRequestOf(REQUEST)).toEqual({ id: 'ho_abcdefgh12', note: 'Focus on the phone layout' });
    const noNote = REQUEST.replace("\nThe person's note for it: Focus on the phone layout", '');
    expect(handoffRequestOf(noNote)).toEqual({ id: 'ho_abcdefgh12', note: null });
    // A sender's own tag was defused on the box: a zero-width space ahead of it.
    expect(handoffRequestOf(`​${REQUEST}`)).toBeNull();
    expect(handoffRequestOf('please <termag-handoff-request id="ho_abcdefgh12">')).toBeNull();
    expect(handoffRequestOf(null)).toBeNull();
  });
});

describe('handoffSummary', () => {
  it('takes the first line under Goal, State and Next steps, headings with or without a gloss', () => {
    const md = '## Goal\nShip the ring.\nMore.\n## State: what is done\n- PR 1 built\n- PR 2 built\n## Decisions\nx\n## Next steps\n1. Phone layout\n';
    expect(handoffSummary(md)).toEqual({ goal: 'Ship the ring.', state: 'PR 1 built', next: 'Phone layout' });
    expect(handoffSummary('no headings')).toEqual({ goal: null, state: null, next: null });
  });
});

describe('handoffAction', () => {
  const base = { offered: 'ready' as const, agentName: 'Claude', runnerReady: true, running: false, held: false, busy: false, sessionId: 's1' };
  it('is hidden without the offer, and enabled only on an idle chat with a context', () => {
    expect(handoffAction({ ...base, offered: null })).toBeNull();
    expect(handoffAction(base)).toEqual({ enabled: true, reason: null });
    expect(handoffAction({ ...base, offered: 'update' })?.reason).toMatch(/needs an update/);
    expect(handoffAction({ ...base, running: true })?.reason).toBe('Wait for Claude to finish, or stop it, first.');
    expect(handoffAction({ ...base, held: true })?.enabled).toBe(false);
    expect(handoffAction({ ...base, busy: true })?.enabled).toBe(false);
    expect(handoffAction({ ...base, sessionId: null })?.reason).toBe('Nothing to hand off yet.');
  });
});

describe('the chat during a handoff (sdkChat.ts)', () => {
  it('says it is writing a handoff while the write turn runs, then that it handed off', () => {
    let s = applyEvent(emptyChat, { type: 'turn-start', text: REQUEST, resumed: true, live: false });
    expect(chatStatus(s).text).toMatch(/writing a handoff/);
    // A tool it runs is named, as any turn's is: never hidden behind "writing a handoff" (Security Agent, #2323).
    const tool = applyEvent(s, { type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } }] } });
    expect(chatStatus(tool).text).not.toMatch(/writing a handoff/);
    s = applyEvent(s, { type: 'turn-end', exitCode: 0 });
    s = applyEvent(s, { type: 'context-cleared', at: '2026-11-24T12:00:00.000Z', handoff: 'ho_abcdefgh12' });
    const divider = s.items.at(-1);
    expect(divider).toMatchObject({ kind: 'divider', variant: 'cleared', handoff: 'ho_abcdefgh12' });
    expect(chatStatus(s).text).toMatch(/handed off/);
    // A clear's word that names no proper id is a plain clear.
    const plain = applyEvent(emptyChat, { type: 'context-cleared', at: '2026-11-24T12:00:00.000Z', handoff: 'bad id' });
    expect(plain.items.at(-1)).not.toHaveProperty('handoff');
  });
});

describe('handoffGroups (Devin, #2323)', () => {
  const user = (key: string, text: string, extra = {}) => ({ kind: 'user' as const, key, text, ...extra });
  const text = (key: string, t: string) => ({ kind: 'text' as const, key, text: t, streaming: false });
  const keys = (gs: ReturnType<typeof handoffGroups>['groups']) => gs.map(g => (g.kind === 'reply' ? g.key : g.item.key));

  it('keeps the handoff\'s reply after its request when a message was sent while it wrote', () => {
    const items = [user('u0', 'hi'), text('t0', 'hello'), user('u1', REQUEST), user('u2', 'Also the arrow', { pending: true, queued: true }), text('t1', '## Goal\nShip it.')];
    const { groups, turns } = handoffGroups(groupTurns(items));
    // groupTurns alone gives the reply to the queued message.
    expect(keys(groupTurns(items))).toEqual(['u0', 'reply:t0', 'u1', 'u2', 'reply:t1']);
    expect(keys(groups)).toEqual(['u0', 'reply:t0', 'u1', 'reply:t1', 'u2']);
    expect(turns.get('u1')).toEqual({ request: { id: 'ho_abcdefgh12', note: 'Focus on the phone layout' }, written: false, failed: false });
    expect(turns.get('reply:t1')).toBe(turns.get('u1'));
    expect(turns.has('u2')).toBe(false);
  });

  it('keeps a handoff whole when a message was sent while it streamed, and holds that message after it (Bugbot, #2323)', () => {
    const tool = { kind: 'tool' as const, key: 'k1', id: 'tu1', name: 'Read', input: { file_path: 'README.md' }, status: 'done' as const } as never;
    // The write turn's first output, the message sent meanwhile (folded in at the end), then the rest of the turn.
    const items = [user('u1', REQUEST), text('t1', 'Checking the README.'), user('u2', 'Also the arrow', { pending: true, queued: true }), tool, text('t2', '## Goal\nShip it.')];
    expect(keys(groupTurns(items))).toEqual(['u1', 'reply:t1', 'u2', 'reply:k1']);
    const { groups, turns } = handoffGroups(groupTurns(items));
    expect(keys(groups)).toEqual(['u1', 'reply:t1', 'u2']);
    const reply = groups[1] as Extract<(typeof groups)[number], { kind: 'reply' }>;
    expect(handoffBody(reply.items)).toBe('## Goal\nShip it.');
    expect(turns.get('reply:t1')).toBe(turns.get('u1'));
    expect(turns.has('u2')).toBe(false);
  });

  it('keeps the handoff whole once the box took the message sent mid-stream, and the clear came (Devin, #2323)', () => {
    const tool = { kind: 'tool' as const, key: 'k1', id: 'tu1', name: 'Read', input: { file_path: 'README.md' }, status: 'done' as const } as never;
    const cleared = { kind: 'divider' as const, key: 'cleared:1', at: '2026-11-24T12:00:00Z', variant: 'cleared' as const, handoff: 'ho_abcdefgh12' };
    // Taken: no longer pending, its turn after the clear.
    const items = [user('u1', REQUEST), text('t1', 'Checking the README.'), user('u2', 'Also the arrow'), tool, text('t2', '## Goal\nShip it.'), cleared, text('t3', 'On it.')];
    const { groups, turns } = handoffGroups(groupTurns(items));
    expect(keys(groups)).toEqual(['u1', 'reply:t1', 'cleared:1', 'u2', 'reply:t3']);
    expect(handoffBody((groups[1] as Extract<(typeof groups)[number], { kind: 'reply' }>).items)).toBe('## Goal\nShip it.');
    expect(turns.get('u1')).toMatchObject({ written: true });
  });

  it('draws a held message after the handoff\'s divider once it came, its turn started or not (Bugbot, #2323)', () => {
    const cleared = { kind: 'divider' as const, key: 'cleared:1', at: '2026-11-24T12:00:00Z', variant: 'cleared' as const, handoff: 'ho_abcdefgh12' };
    // Its turn started: no longer pending, though still marked queued; its reply came after the clear.
    const items = [user('u1', REQUEST), user('u2', 'Also the arrow', { queued: true }), text('t1', '## Goal\nShip it.'), cleared, text('t2', 'On it.')];
    const { groups, turns } = handoffGroups(groupTurns(items));
    expect(keys(groups)).toEqual(['u1', 'reply:t1', 'cleared:1', 'u2', 'reply:t2']);
    expect(turns.get('u1')).toMatchObject({ written: true, failed: false });
  });

  it('is written once its clear names it, and failed when it was stopped or the chat moved on without one', () => {
    const cleared = { kind: 'divider' as const, key: 'cleared:1', at: '2026-11-24T12:00:00Z', variant: 'cleared' as const, handoff: 'ho_abcdefgh12' };
    expect(handoffGroups(groupTurns([user('u1', REQUEST), text('t1', 'x'), cleared])).turns.get('u1')).toMatchObject({ written: true, failed: false });
    const stopped = handoffGroups(groupTurns([user('u1', REQUEST), text('t1', 'half a'), { kind: 'error' as const, key: 'e1', text: 'Stopped' } as never]));
    expect(stopped.turns.get('u1')).toMatchObject({ written: false, failed: true });
    const movedOn = handoffGroups(groupTurns([user('u1', REQUEST), text('t1', 'x'), user('u2', 'next')]));
    expect(movedOn.turns.get('u1')).toMatchObject({ written: false, failed: true });
  });

  it('takes no people-only message as one that moved the chat on, and puts it back where it was (Bugbot, #2800)', () => {
    const r = handoffGroups(groupTurns([user('u1', REQUEST), user('p1', 'option 2?', { peopleOnly: true }), text('t1', 'x')]));
    expect(r.turns.get('u1')).toMatchObject({ failed: false });
    expect(r.groups.map(g => (g.kind === 'reply' ? g.key : g.item.key))).toEqual(['u1', 'p1', expect.stringContaining('t1')]);
    const typed = handoffGroups(groupTurns([user('p2', REQUEST, { peopleOnly: true })]));
    expect(typed.turns.size).toBe(0);
  });

  it('leaves a chat without a handoff as it was', () => {
    const gs = groupTurns([user('u0', 'hi'), text('t0', 'hello')]);
    expect(handoffGroups(gs).groups).toEqual(gs);
  });
});

describe('handoffBody', () => {
  it('is the reply\'s last text, as the box keeps it (a Codex turn says more before its result)', () => {
    expect(handoffBody([{ kind: 'text', key: 'a', text: 'Let me look first.', streaming: false }, { kind: 'text', key: 'b', text: ' ## Goal\nShip it. ', streaming: false }])).toBe('## Goal\nShip it.');
    expect(handoffBody([])).toBe('');
  });
});

describe('a handoff that ended with no reply, and its Retry (Devin, #2323)', () => {
  const user = (key: string, text: string, extra = {}) => ({ kind: 'user' as const, key, text, ...extra });
  const text = (key: string, t: string) => ({ kind: 'text' as const, key, text: t, streaming: false });
  it('leaves a queued message its own too once its turn started, though it is still marked queued (Devin, #2323)', () => {
    const { groups, turns } = handoffGroups(groupTurns([user('u1', REQUEST), user('u2', 'queued then', { queued: true }), text('t2', 'its answer')]));
    expect(groups.map(g => (g.kind === 'reply' ? g.key : g.item.key))).toEqual(['u1', 'u2', 'reply:t2']);
    expect(turns.has('reply:t2')).toBe(false);
    expect(turns.get('u1')).toMatchObject({ failed: true });
  });

  it('leaves the next message and its reply their own when the write turn wrote nothing', () => {
    const { groups, turns } = handoffGroups(groupTurns([user('u1', REQUEST), user('u2', 'next question'), text('t2', 'an answer')]));
    expect(groups.map(g => (g.kind === 'reply' ? g.key : g.item.key))).toEqual(['u1', 'u2', 'reply:t2']);
    expect(turns.get('u1')).toMatchObject({ failed: true });
    expect(turns.has('reply:t2')).toBe(false);
  });

  it('splits a failed write turn\'s output from a follow-up\'s answer that landed in one reply (Devin, #2323)', () => {
    const err = { kind: 'error' as const, key: 'e1', text: 'Stopped' } as never;
    const { groups, turns } = handoffGroups(groupTurns([user('u1', REQUEST), user('u2', 'meanwhile', { queued: true }), text('t1', 'half a handoff'), err, text('t2', 'the answer')]));
    expect(groups.map(g => (g.kind === 'reply' ? `${g.key}[${g.items.map(it => it.key).join(',')}]` : g.item.key))).toEqual(['u1', 'reply:t1:handoff[t1,e1]', 'u2', 'reply:t1[t2]']);
    expect(turns.get('u1')).toMatchObject({ failed: true });
    expect(turns.get('reply:t1:handoff')).toMatchObject({ failed: true });
    expect(turns.has('reply:t1')).toBe(false);
  });

  it('leaves no empty reply when the follow-up has said nothing yet (Bugbot, #2323)', () => {
    const err = { kind: 'error' as const, key: 'e1', text: 'Stopped' } as never;
    const { groups } = handoffGroups(groupTurns([user('u1', REQUEST), user('u2', 'meanwhile', { queued: true }), text('t1', 'half a handoff'), err]));
    expect(groups.map(g => (g.kind === 'reply' ? `${g.key}[${g.items.map(it => it.key).join(',')}]` : g.item.key))).toEqual(['u1', 'reply:t1:handoff[t1,e1]', 'u2']);
  });

  it('splits where the box said the handoff wasn\'t written, though the write turn left no output, before the follow-up\'s own error (Devin, #2323)', () => {
    let st = applyEvent(emptyChat, { type: 'turn-start', text: REQUEST, resumed: true, live: false });
    st = applyEvent(st, { type: 'handoff-not-written', id: 'ho_abcdefgh12' });
    const said = st.items.at(-1)!;
    const err = { kind: 'error' as const, key: 'e2', text: 'Overloaded' } as never;
    const { groups } = handoffGroups(groupTurns([user('u1', REQUEST), user('u2', 'meanwhile', { queued: true }), said, text('t2', 'the answer'), err]));
    expect(groups.map(g => (g.kind === 'reply' ? g.items.map(it => it.key).join(',') : g.item.key))).toEqual(['u1', said.key, 'u2', 't2,e2']);
  });

  it('reads as not finished when the box said none was written, nothing else after it (Bugbot, Devin, #2323)', () => {
    let st = applyEvent(emptyChat, { type: 'turn-start', text: REQUEST, resumed: true, live: false });
    st = applyEvent(st, { type: 'handoff-not-written', id: 'ho_abcdefgh12' });
    const said = st.items.at(-1)!;
    expect(handoffGroups(groupTurns([user('u1', REQUEST), said])).turns.get('u1')).toMatchObject({ written: false, failed: true });
  });

  it('offers no Retry of the box\'s own request', () => {
    const s = applyEvent(applyEvent(emptyChat, { type: 'turn-start', text: REQUEST, resumed: true, live: false }), { type: 'result', is_error: true, subtype: 'error_during_execution', result: 'boom' });
    expect(retryMessage(applyEvent(s, { type: 'turn-end', exitCode: 1 }))).toBeNull();
  });

  it('keeps the prose between tool runs, only the last text being the card', () => {
    const tool = (key: string) => ({ kind: 'tool' as const, key, id: key, name: 'Read', input: {}, inputJson: '{}', result: 'x', isError: false, done: true });
    const shown = handoffShown([tool('a') as never, text('p', 'Now the tests.'), tool('b') as never, text('h', '## Goal\nShip it.')]);
    expect(shown.map(it => it.key)).toEqual(['a', 'p', 'b']);
  });
});

describe('the source of a Restart (sdkChat.ts)', () => {
  it('keeps where it continued, from the box\'s live word', () => {
    const s = applyEvent(emptyChat, { type: 'handed-off', id: 'ho_abcdefgh12', at: '2026-11-24T12:00:00Z', to: { workstream: 'fix-2', workstreamId: 'ws2' } });
    expect(s.handedOff).toEqual({ id: 'ho_abcdefgh12', at: '2026-11-24T12:00:00Z', to: { workstream: 'fix-2', workstreamId: 'ws2' } });
    expect(applyEvent(emptyChat, { type: 'handed-off', id: 'ho_abcdefgh12' }).handedOff ?? null).toBeNull();
  });
});

describe('a Restart\'s write turn in its source', () => {
  it('went through once the box says where the session continued, though no clear follows', () => {
    const user = (key: string, text: string) => ({ kind: 'user' as const, key, text });
    const text = (key: string, t: string) => ({ kind: 'text' as const, key, text: t, streaming: false });
    const items = [user('u1', REQUEST), text('t1', '## Goal\nx'), user('u2', 'sent here anyway'), text('t2', 'ok')];
    expect(handoffGroups(groupTurns(items)).turns.get('u1')).toMatchObject({ written: false, failed: true });
    expect(handoffGroups(groupTurns(items), 'ho_abcdefgh12').turns.get('u1')).toMatchObject({ written: true, failed: false });
  });
});

