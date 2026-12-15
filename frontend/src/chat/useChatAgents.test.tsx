// @vitest-environment jsdom
// The card's read of a session's agents: one still going
// behind many newer ones that ended is read from past the first page.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatAgent, ChatAgentsPage, ChatAgentState } from './chatAgents';
import { cardAgents } from './chatAgents';
import { AGENTS_IDLE_POLL_MS, CARD_AGENTS_LIMIT, GOING_PAGE_LIMIT, GOING_PAGES, useChatAgents } from './useChatAgents';

const mocks = vi.hoisted(() => ({ agents: vi.fn() }));
vi.mock('../services/api', async importOriginal => {
  const actual = await importOriginal<typeof import('../services/api')>();
  return { ...actual, chatApi: { ...actual.chatApi, agents: mocks.agents } };
});

const agent = (id: string, state: ChatAgentState): ChatAgent => ({
  kind: 'ask', id, title: `t ${id}`, chat: { projectId: 'p', workstream: `ask-${id}` }, state, model: null, provider: null, costUsd: null,
  createdAt: '2026-11-24T13:00:00.000Z', endedAt: null,
});
const ended = (from: number, n: number) => Array.from({ length: n }, (_, i) => agent(`d${from + i}`, 'done'));
const page = (agents: ChatAgent[], next: string | null, active: number): ChatAgentsPage => ({ agents, next, counts: { total: 120, active, costUsd: 0 } });

let root: Root;
let got: ChatAgentsPage | null = null;
function Probe({ allGoing }: { allGoing: boolean }) {
  got = useChatAgents('p', 'main', false, true, allGoing);
  return null;
}
const flush = async () => { for (let i = 0; i < 8; i++) await act(async () => { await Promise.resolve(); }); };

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  root = createRoot(document.createElement('div'));
  got = null;
  mocks.agents.mockReset();
});
afterEach(() => { act(() => root.unmount()); });

describe('the card\'s agents still going', () => {
  it('include one still going behind 50 newer ones that ended', async () => {
    mocks.agents.mockImplementation((_p: string, _w: string, opts: { cursor?: string }) => Promise.resolve(
      !opts.cursor ? page(ended(0, CARD_AGENTS_LIMIT), 'c1', 1) : page([...ended(50, 10), agent('old', 'working')], null, 1),
    ));
    act(() => root.render(<Probe allGoing />));
    await flush();
    expect(mocks.agents).toHaveBeenCalledWith('p', 'main', { cursor: 'c1', limit: GOING_PAGE_LIMIT });
    expect(cardAgents(got!.agents).map(a => a.id)).toContain('old');
  });

  it('read no further when the first page has every one counted', async () => {
    mocks.agents.mockResolvedValue(page([agent('w', 'working'), ...ended(0, 49)], 'c1', 1));
    act(() => root.render(<Probe allGoing />));
    await flush();
    expect(mocks.agents).toHaveBeenCalledTimes(1);
  });

  it(`read at most ${GOING_PAGES} pages past the first`, async () => {
    mocks.agents.mockImplementation((_p: string, _w: string, opts: { cursor?: string }) => Promise.resolve(page(ended(0, 5), `${opts.cursor ?? ''}n`, 3)));
    act(() => root.render(<Probe allGoing />));
    await flush();
    expect(mocks.agents).toHaveBeenCalledTimes(1 + GOING_PAGES);
  });

  it('without allGoing (the Agents tab, which pages on) are the first page as read', async () => {
    mocks.agents.mockResolvedValue(page(ended(0, CARD_AGENTS_LIMIT), 'c1', 1));
    act(() => root.render(<Probe allGoing={false} />));
    await flush();
    expect(mocks.agents).toHaveBeenCalledTimes(1);
    expect(got!.agents).toHaveLength(CARD_AGENTS_LIMIT);
  });
});

describe('a 404 (the flag off for the caller)', () => {
  const off = () => Object.assign(new Error('Not found'), { response: { status: 404 } });
  afterEach(() => { vi.useRealTimers(); });

  it('is an answer, none, on the first read, and reads no more', async () => {
    vi.useFakeTimers();
    mocks.agents.mockRejectedValue(off());
    act(() => root.render(<Probe allGoing />));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(got).toEqual({ agents: [], next: null, counts: { total: 0, active: 0, costUsd: 0 } });
    await act(async () => { await vi.advanceTimersByTimeAsync(AGENTS_IDLE_POLL_MS * 2); });
    expect(mocks.agents).toHaveBeenCalledTimes(1);
  });

  it("drops the list it read before the flag went off", async () => {
    vi.useFakeTimers();
    mocks.agents.mockResolvedValueOnce(page([agent('w', 'done')], null, 0)).mockRejectedValue(off());
    act(() => root.render(<Probe allGoing />));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(got!.agents.map(a => a.id)).toEqual(['w']);
    await act(async () => { await vi.advanceTimersByTimeAsync(AGENTS_IDLE_POLL_MS); });
    expect(got!.agents).toEqual([]);
  });
});
