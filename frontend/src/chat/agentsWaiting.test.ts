import { describe, expect, it } from 'vitest';
import { holdCards, lastWords, readWontMend, waitingAgents, waitingCards, waitingOpensAs, withWaitingState } from './agentsWaiting';
import type { ChatItem } from './sdkChat';

const text = (key: string, t: string) => ({ kind: 'text', key, text: t, streaming: false }) as ChatItem;
const card = (key: string, kind: 'approval' | 'question', state: string) => ({ kind, key, state }) as unknown as ChatItem;

describe('agents waiting on you', () => {
  it('picks the agents whose turn waits on the person', () => {
    expect(waitingAgents([{ status: 'waiting' }, { status: 'working' }, { status: 'idle' }] as never[])).toHaveLength(1);
  });

  it('takes the approvals and questions still waiting', () => {
    const items = [card('a', 'approval', 'allowed'), card('b', 'approval', 'waiting'), text('t', 'hi'), card('c', 'question', 'waiting'), card('d', 'question', 'answered')];
    expect(waitingCards(items).map(i => i.key)).toEqual(['b', 'c']);
  });

  it('keeps a card it showed waiting once it is answered, and holds only the waiting ones', () => {
    const before = [card('a', 'approval', 'allowed'), card('b', 'approval', 'waiting'), card('c', 'question', 'waiting')];
    const held = holdCards(new Set(), before);
    expect([...held]).toEqual(['b', 'c']);
    expect(holdCards(held, before)).toBe(held);
    const after = [card('a', 'approval', 'allowed'), card('b', 'approval', 'allowed'), card('c', 'question', 'answered')];
    expect(waitingCards(after).map(i => i.key)).toEqual([]);
    expect(waitingCards(after, held).map(i => i.key)).toEqual(['b', 'c']);
  });

  it('gives up reading only on a 4xx that reading again will not mend', () => {
    expect(readWontMend({ response: { status: 404 } })).toBe(true);
    expect(readWontMend({ response: { status: 403 } })).toBe(true);
    expect(readWontMend({ response: { status: 429 } })).toBe(false);
    // A chat still coming up mends (Devin): its project is being set up, or its box's agent awaits the chat runner.
    expect(readWontMend({ response: { status: 409, data: { code: 'setup' } } })).toBe(false);
    expect(readWontMend({ response: { status: 409, data: { code: 'runner-missing' } } })).toBe(false);
    expect(readWontMend({ response: { status: 409, data: { code: 'not-a-chat' } } })).toBe(true);
    expect(readWontMend({ response: { status: 502 } })).toBe(false);
    expect(readWontMend(new Error('Network Error'))).toBe(false);
  });

  it("reads the chat's last paragraph, clipped", () => {
    expect(lastWords([])).toBeNull();
    expect(lastWords([text('a', 'first'), text('b', 'Intro.\n\nShould I  keep\nthe old API?'), text('c', '  ')])).toBe('Should I keep the old API?');
    expect(lastWords([text('a', 'x'.repeat(300))], 10)).toBe(`${'x'.repeat(9)}…`);
  });
});

describe('withWaitingState', () => {
  const agent = (state: string, workstream: string | null) =>
    ({ state, chat: workstream ? { projectId: 'p1', workstream } : null }) as never as { state: string; chat: { projectId: string; workstream: string } | null };
  it('reads a going agent whose own chat waits on you as Needs you, and leaves the rest', () => {
    const rows = [{ key: 'p1|ask-a', status: 'waiting' }, { key: 'p1|ask-b', status: 'working' }, { key: 'p1|ask-c', status: 'waiting' }];
    const out = withWaitingState([agent('working', 'ask-a'), agent('working', 'ask-b'), agent('done', 'ask-c'), agent('starting', null)] as never[], rows as never[]);
    expect(out.map((a: { state: string }) => a.state)).toEqual(['needs_input', 'working', 'done', 'starting']);
  });
  it('is the server\'s word with no rows', () => {
    expect(withWaitingState([agent('working', 'ask-a')] as never[], undefined).map((a: { state: string }) => a.state)).toEqual(['working']);
  });
});

describe('waitingOpensAs', () => {
  const ask = (parent: string) => ({ projectId: 'p1', workstream: 'ask-t1', askThreadId: 't1', askParent: { projectId: 'p1', workstream: parent } });
  it("opens an ask this chat sent as its tab, though the chat's transcript doesn't name it", () => {
    expect(waitingOpensAs(ask('main'), 'p1|main', true)).toEqual({ askThread: 't1' });
  });
  it("opens its chat where the panel takes no tabs, for an ask a deeper agent sent, and for a session", () => {
    expect(waitingOpensAs(ask('main'), 'p1|main', false)).toEqual({ chat: { projectId: 'p1', workstream: 'ask-t1' } });
    expect(waitingOpensAs(ask('child'), 'p1|main', true)).toEqual({ chat: { projectId: 'p1', workstream: 'ask-t1' } });
    expect(waitingOpensAs({ projectId: 'p1', workstream: 'ws-2', askThreadId: null, askParent: null }, 'p1|main', true)).toEqual({ chat: { projectId: 'p1', workstream: 'ws-2' } });
  });
});
