import { describe, expect, it } from 'vitest';
import { chatRowState, liveUnlessWaiting, sidebarLive } from './rowState';
import type { InboxRow } from '../mobile/inbox';

function row(over: Partial<InboxRow> = {}): InboxRow {
  return {
    status: 'idle', waitingReason: null, band: 'other', ring: null, review: null, message: null,
    ...over,
  } as InboxRow;
}

describe('chatRowState', () => {
  it('is working while a turn runs, from the hooks or the live chat, while the box sets it up, and while Devin reviews', () => {
    expect(chatRowState(row({ status: 'working', band: 'running' }), undefined, null)).toMatchObject({ kind: 'working', text: 'Working' });
    expect(chatRowState(row(), { tone: 'working', text: 'Working · Edit · evaluator.ts', preview: 'Looking at it' }, null))
      .toEqual({ kind: 'working', text: 'Working · Edit · evaluator.ts', message: 'Looking at it', unseen: false });
    expect(chatRowState(row(), { tone: 'setup', text: 'Working · setting up · starting claude', preview: null }, null).kind).toBe('working');
    expect(chatRowState(row({ status: 'not_running' }), undefined, 'cloning')).toMatchObject({ kind: 'working', text: 'Working · setting up' });
    expect(chatRowState(row({ ring: 'reviewing', band: 'reviewing', review: { pr: 12 } as InboxRow['review'] }), undefined, null))
      .toMatchObject({ kind: 'working', text: 'Working · reviewing #12' });
  });

  it('asks for approval in amber, and for an answer in blue', () => {
    expect(chatRowState(row({ status: 'waiting', waitingReason: 'approval', band: 'attention' }), undefined, null))
      .toMatchObject({ kind: 'approval', text: 'Needs you · approval' });
    expect(chatRowState(row({ status: 'waiting', waitingReason: 'user_input', band: 'attention' }), undefined, null))
      .toMatchObject({ kind: 'unread', text: 'Needs you · a question' });
    expect(chatRowState(row({ status: 'waiting', band: 'attention' }), undefined, null)).toMatchObject({ kind: 'unread', text: 'Needs you' });
    // An open chat whose turn waits on an approval card: amber too, never the red of a failed turn.
    expect(chatRowState(row(), { tone: 'approval', text: 'Needs you · allow or deny: Post a comment', preview: null }, null))
      .toMatchObject({ kind: 'approval', text: 'Needs you · allow or deny: Post a comment' });
  });

  it('marks a finished review that needs you in blue, even while the agent works, as its words say', () => {
    expect(chatRowState(row({ ring: 'done', band: 'attention' }), undefined, null)).toMatchObject({ kind: 'unread', text: 'Needs you · review ready' });
    expect(chatRowState(row({ status: 'working', ring: 'done', band: 'attention' }), undefined, null))
      .toMatchObject({ kind: 'unread', text: 'Needs you · review ready' });
  });

  it('is red when the live turn stopped on an error, whatever the hooks say', () => {
    expect(chatRowState(row({ status: 'working' }), { tone: 'error', text: 'Needs you · failed', preview: null }, null))
      .toEqual({ kind: 'error', text: 'Needs you · failed', message: null, unseen: false });
  });

  it('follows the live status over the hooks when there is one, so the mark says what the words say', () => {
    const idle = { tone: 'idle' as const, text: 'Idle · your turn', preview: null };
    expect(chatRowState(row({ status: 'waiting', waitingReason: 'approval', band: 'attention' }), idle, null))
      .toMatchObject({ kind: 'done', text: 'Idle' });
    // A stored chat whose box is down: no agent runs, so the open chat's row is Not running too.
    expect(chatRowState(row(), { tone: 'off', text: 'Not running · box is stopped, sending a message starts it', preview: null }, null))
      .toMatchObject({ kind: 'off', text: 'Not running · box is stopped, sending a message starts it' });
  });

  // From review: "if I have a session in Idle and i click to a different session, that section header changes to
  // Needs you.... why????" His Review with Devin had fallen back to a review pane in the session and finished unseen.
  // The open chat's Idle hid it, so the card moved to Needs you only once he left. A review pane is the one thing the
  // open chat knows nothing of, so it decides the open card as it does the closed one.
  describe('a review pane beside the chat: the same state open or not', () => {
    const idle = { tone: 'idle' as const, text: 'Idle · your turn', preview: 'Done: the PR is green' };
    const working = { tone: 'working' as const, text: 'Working · Edit · evaluator.ts', preview: null };
    const review = (state: 'reviewing' | 'waiting' | 'done') => ({ pr: 1463, state } as InboxRow['review']);
    const both = (r: InboxRow, live: typeof idle | typeof working) => {
      const open = chatRowState(r, live, null);
      const closed = chatRowState(r, undefined, null);
      return { open: [open.kind, open.text], closed: [closed.kind, closed.text] };
    };

    it('reads a finished review that you have not looked at as Needs you, in its own words, open or not', () => {
      const ready = row({ ring: 'done', band: 'attention', review: review('done') });
      expect(both(ready, idle)).toEqual({ open: ['unread', 'Needs you · review #1463 ready'], closed: ['unread', 'Needs you · review #1463 ready'] });
      // Its agent at work beside it doesn't hide it either, as it doesn't when the chat is closed.
      expect(both({ ...ready, status: 'working' }, working).open).toEqual(['unread', 'Needs you · review #1463 ready']);
      // The chat's last words stay the card's message.
      expect(chatRowState(ready, idle, null).message).toBe('Done: the PR is green');
      // Devin asking reads the same way.
      expect(both(row({ ring: 'waiting', band: 'attention', review: review('waiting') }), idle))
        .toEqual({ open: ['unread', 'Needs you · Devin'], closed: ['unread', 'Needs you · Devin'] });
      // The review leads it, so its clock is the review's (chat/sessionCard.ts chipSince), open or not.
      expect([chatRowState(ready, idle, null).reviewLed, chatRowState(ready, undefined, null).reviewLed]).toEqual([true, true]);
    });

    // Devin, #2015: the open chat's own error or approval still comes first, and it's the session's state, not the
    // review's, so its clock stays the session's.
    it("lets the open chat's error or approval lead over the review, as the session's own state", () => {
      const ready = row({ ring: 'done', band: 'attention', review: review('done') });
      for (const live of [{ tone: 'error' as const, text: 'Needs you · failed', preview: null }, { tone: 'approval' as const, text: 'Needs you · allow or deny: Bash', preview: null }]) {
        const st = chatRowState(ready, live, null);
        expect([st.kind, st.text, st.reviewLed], live.tone).toEqual([live.tone, live.text, undefined]);
      }
      // A turn running beside a review that's still reading is the turn's.
      expect(chatRowState(row({ ring: 'reviewing', band: 'reviewing', review: review('reviewing') }), working, null).reviewLed).toBeUndefined();
    });

    it('reads a review that is still reading as Working, open or not', () => {
      const reading = row({ ring: 'reviewing', band: 'reviewing', review: review('reviewing') });
      expect(both(reading, idle)).toEqual({ open: ['working', 'Working · reviewing #1463'], closed: ['working', 'Working · reviewing #1463'] });
      expect([chatRowState(reading, idle, null).reviewLed, chatRowState(reading, undefined, null).reviewLed]).toEqual([true, true]);
    });

    it('open, then left, then a new turn ends: it moves only when something new needs you', () => {
      // Open, its turn ended: Idle. Leave it (no live status): still Idle.
      const rest = row({ status: 'idle' });
      expect(both(rest, idle)).toEqual({ open: ['done', 'Idle'], closed: ['done', 'Idle'] });
      // A new turn runs, then ends while you're elsewhere: Working, then Idle with the unseen dot, never Needs you.
      expect(chatRowState(row({ status: 'working' }), undefined, null).kind).toBe('working');
      expect(chatRowState(rest, undefined, null, true)).toMatchObject({ kind: 'done', unseen: true });
      // Its review finishes: now something needs you, open or not.
      const ready = row({ ring: 'done', band: 'attention', review: review('done') });
      expect([chatRowState(ready, idle, null).kind, chatRowState(ready, undefined, null).kind]).toEqual(['unread', 'unread']);
      // Looked at (the side panel's Review tab marks it seen, and the sweep drops its ring): Idle again, open or not.
      const seen = row({ ring: null, band: 'other', review: { pr: 1463, state: 'done' } as InboxRow['review'] });
      expect([chatRowState(seen, idle, null).kind, chatRowState(seen, undefined, null).kind]).toEqual(['done', 'done']);
    });
  });

  it('keeps a session that came to rest since you looked in its own state, with " · unread" and the dot', () => {
    expect(chatRowState(row({ message: 'All green' }), undefined, null, true))
      .toEqual({ kind: 'done', text: 'Idle · unread', message: 'All green', unseen: true });
    expect(chatRowState(row({ status: 'not_running' }), undefined, null, true))
      .toMatchObject({ kind: 'off', text: 'Not running · unread', unseen: true });
    // What needs you, or runs, says so first; an open chat's live status still decides alone.
    expect(chatRowState(row({ status: 'waiting', waitingReason: 'approval', band: 'attention' }), undefined, null, true))
      .toMatchObject({ kind: 'approval', unseen: false });
    expect(chatRowState(row({ status: 'working', band: 'running' }), undefined, null, true)).toMatchObject({ kind: 'working', unseen: false });
    expect(chatRowState(row(), { tone: 'idle', text: 'Idle · your turn', preview: null }, null, true)).toMatchObject({ kind: 'done', unseen: false });
  });

  // a box that parks leaves a waiting status standing, and the open chat on it read Not running, so the
  // redesign's Group by Status filed a session with an unanswered question or approval under Not running.
  it('never reads a session that waits on you as Not running in the redesign, open or not', () => {
    const parked = { tone: 'off' as const, text: 'Not running · box is stopped, sending a message starts it', preview: null };
    const approval = row({ status: 'waiting', waitingReason: 'approval', band: 'attention' });
    const question = row({ status: 'waiting', waitingReason: 'user_input', band: 'attention' });
    const review = row({ ring: 'done', band: 'attention' });
    expect(liveUnlessWaiting(approval, parked)).toBeUndefined();
    expect(chatRowState(approval, liveUnlessWaiting(approval, parked), null)).toMatchObject({ kind: 'approval', text: 'Needs you · approval' });
    expect(chatRowState(question, liveUnlessWaiting(question, parked), null)).toMatchObject({ kind: 'unread', text: 'Needs you · a question' });
    expect(chatRowState(review, liveUnlessWaiting(review, parked), null)).toMatchObject({ kind: 'unread', text: 'Needs you · review ready' });
    // Nothing waits: a parked chat is Not running, as before.
    expect(chatRowState(row(), liveUnlessWaiting(row(), parked), null)).toMatchObject({ kind: 'off' });
    // With the box up the live chat still decides alone (it knows better than the hooks).
    const idle = { tone: 'idle' as const, text: 'Idle · your turn', preview: null };
    expect(liveUnlessWaiting(approval, idle)).toBe(idle);
    expect(liveUnlessWaiting(approval, undefined)).toBeUndefined();
  });

  // ("clicking on subagent sometimes moves it to not running"): nothing moves a session's status when its
  // box parks, so a parked session read Idle until it was opened, and Not running (its chat's own line) once it was.
  it("reads a session whose box is down as Not running, in its open chat's words, unless it waits on you", () => {
    const box = (status: string, kind = 'ec2') => ({ id: 'b1', kind, status, ec2InstanceId: kind === 'ec2' ? 'i-1' : null }) as never;
    const words = 'Not running · box is stopped, sending a message starts it';
    expect(chatRowState(row({ message: 'All green' }), undefined, null, false, box('stopped')))
      .toEqual({ kind: 'off', text: words, message: 'All green', unseen: false });
    // What the open chat publishes for it is the same.
    const open = chatRowState(row(), liveUnlessWaiting(row(), { tone: 'off', text: words, preview: null }), null);
    expect(chatRowState(row(), undefined, null, false, box('stopped'))).toMatchObject({ kind: open.kind, text: open.text });
    // A Working the parked box never finished, a review pane on it, a hibernated or stopping box: all Not running.
    expect(chatRowState(row({ status: 'working', band: 'running' }), undefined, null, false, box('stopped')).kind).toBe('off');
    expect(chatRowState(row({ ring: 'reviewing', band: 'reviewing' }), undefined, null, false, box('stopped')).kind).toBe('off');
    expect(chatRowState(row(), undefined, null, false, box('hibernated')).text).toBe('Not running · box is hibernated, sending a message starts it');
    expect(chatRowState(row(), undefined, null, false, box('stopping')).kind).toBe('off');
    // Unseen keeps its dot.
    expect(chatRowState(row(), undefined, null, true, box('stopped'))).toEqual({ kind: 'off', text: `${words} · unread`, message: null, unseen: true });
    // Waiting on you stays Needs you.
    expect(chatRowState(row({ status: 'waiting', waitingReason: 'approval', band: 'attention' }), undefined, null, false, box('stopped')).kind).toBe('approval');
    expect(chatRowState(row({ ring: 'done', band: 'attention' }), undefined, null, false, box('stopped')).kind).toBe('unread');
    // A box that's up, one that isn't EC2 (a laptop, a stand-in), or no box: the hooks' word, as before.
    expect(chatRowState(row(), undefined, null, false, box('ready')).kind).toBe('done');
    expect(chatRowState(row(), undefined, null, false, box('stopped', 'external')).kind).toBe('done');
    expect(chatRowState(row(), undefined, null, false, null).kind).toBe('done');
    // An open chat's own line still decides.
    expect(chatRowState(row(), { tone: 'working', text: 'Working · starting the box…', preview: null }, null, false, box('stopped')).kind).toBe('working');
  });

  it("keeps only a start from the open chat's line while its box is down", () => {
    const box = (status: string) => ({ id: 'b1', kind: 'ec2', status, ec2InstanceId: 'i-1' }) as never;
    const offline = { tone: 'error' as const, text: "Needs you · The box's agent is offline", preview: null };
    const off = { tone: 'off' as const, text: 'Not running · box is stopped, sending a message starts it', preview: null };
    const starting = { tone: 'working' as const, text: 'Working · starting the box…', preview: null };
    // What the open chat says of a box that's down is the box's state: the row reads it from the box instead.
    expect(sidebarLive(row(), offline, box('stopped'))).toBeUndefined();
    expect(sidebarLive(row(), off, box('stopped'))).toBeUndefined();
    expect(chatRowState(row(), sidebarLive(row(), offline, box('stopped')), null, false, box('stopped')).kind).toBe('off');
    // Starting it (a send, or a continuation) is newer than the box's state.
    expect(sidebarLive(row(), starting, box('stopped'))).toBe(starting);
    expect(sidebarLive(row(), { tone: 'setup', text: 'Working · setting up', preview: null }, box('stopped'))?.tone).toBe('setup');
    // With the box up the open chat decides, and a session that waits on you stays in Needs you, as before.
    expect(sidebarLive(row(), offline, box('ready'))).toBe(offline);
    expect(sidebarLive(row(), offline, null)).toBe(offline);
    expect(sidebarLive(row({ status: 'waiting', band: 'attention' }), off, box('ready'))).toBeUndefined();
  });

  it('shows nothing for done, and dims an agent that is not running', () => {
    expect(chatRowState(row({ message: 'All green' }), undefined, null)).toEqual({ kind: 'done', text: 'Idle', message: 'All green', unseen: false });
    expect(chatRowState(row(), { tone: 'idle', text: 'Idle · your turn', preview: 'Want it on?' }, null))
      .toEqual({ kind: 'done', text: 'Idle', message: 'Want it on?', unseen: false });
    expect(chatRowState(row({ status: 'not_running' }), undefined, null)).toMatchObject({ kind: 'off', text: 'Not running' });
  });
});
