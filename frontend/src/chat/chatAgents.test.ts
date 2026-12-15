import { describe, expect, it } from 'vitest';
import { agentCost, agentCostLabel, agentMark, agentName, agentsSummary, agentSub, cardAgents, isAgentCounted, isAgentGoing, withOlderGoing, type ChatAgent, type ChatAgentsPage, type ChatAgentState } from './chatAgents';

const agent = (id: string, state: ChatAgentState, kind: ChatAgent['kind'] = 'ask'): ChatAgent => ({
  kind, id, title: `t ${id}`, chat: null, state, model: null, provider: null, costUsd: null, createdAt: '2026-11-24T13:00:00.000Z', endedAt: null,
});

describe('the card\'s agents', () => {
  it('keeps every one still going and the newest ended ones', () => {
    const list = [agent('a', 'done'), agent('b', 'working'), agent('c', 'failed'), agent('d', 'needs_input'), agent('e', 'done')];
    expect(cardAgents(list, 2).map(a => a.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('counts a blocked or waiting session as going', () => {
    expect(['queued', 'starting', 'working', 'blocked', 'needs_input'].every(s => isAgentGoing({ state: s as ChatAgentState }))).toBe(true);
    expect(['done', 'failed', 'canceled'].some(s => isAgentGoing({ state: s as ChatAgentState }))).toBe(false);
  });

  it('treats a spawn the end sweep ended, its state left working, as ended: capped, stopped, "Ended"', () => {
    // The end sweep (agentSpawnSweep.ts) stamps endedAt and leaves the state as it was.
    const gone = { ...agent('g', 'working', 'session'), endedAt: '2026-11-24T12:00:00Z' };
    expect(isAgentGoing(gone)).toBe(false);
    expect(cardAgents([agent('a', 'done'), gone, agent('b', 'working')], 1).map(a => a.id)).toEqual(['a', 'b']);
    expect(agentMark(gone.state, gone.endedAt)).toBe('stopped');
    expect(agentMark('working', null)).toBe('running');
    expect(agentSub(gone)).toBe('Session · Ended');
    expect(agentSub({ ...gone, state: 'failed' })).toBe('Session · Failed');
  });

  it('marks, names and describes each', () => {
    expect(agentMark('working')).toBe('running');
    expect(agentMark('needs_input')).toBe('running');
    expect(agentMark('done')).toBe('done');
    expect(agentMark('failed')).toBe('failed');
    expect(agentMark('canceled')).toBe('stopped');
    expect(agentName({ kind: 'ask', title: '  ' })).toBe('Untitled ask');
    expect(agentName({ kind: 'session', title: null })).toBe('Untitled session');
    expect(agentSub({ kind: 'session', state: 'needs_input' })).toBe('Session · Needs you');
    expect(agentSub({ kind: 'ask', state: 'done' })).toBe('Ask · Finished');
  });

  it('shows dollars, or a dash before the first counted turn', () => {
    expect(agentCost({ costUsd: null })).toBe('—');
    expect(agentCost({ costUsd: 0.001 })).toBe('<$0.01');
    expect(agentCost({ costUsd: 1.234 })).toBe('$1.23');
    expect(agentCost({ costUsd: null, costEstimatedUsd: 0.001 })).toBe('≈<$0.01 est');
    expect(agentCost({ costUsd: 1.234, costEstimatedUsd: 0.5 })).toBe('$1.23');
  });

  it('sums up only what says something', () => {
    expect(agentsSummary({ total: 3, active: 0, costUsd: 0 }, 3)).toBe('');
    expect(agentsSummary({ total: 12, active: 2, costUsd: 1.75 }, 10)).toBe('2 going · $1.75 · 12 in all');
    expect(agentsSummary({ total: 3, active: 1, costUsd: 0, costEstimatedUsd: 0.5 }, 3)).toBe('1 going · ≈$0.50 est');
    expect(agentsSummary({ total: 12, active: 1, costUsd: 0, costEstimatedUsd: 0.5 }, 10)).toBe('1 going · ≈$0.50 est · 12 in all');
  });
});

describe('the agents still going past the first page', () => {
  const page = (agents: ChatAgent[], active: number): ChatAgentsPage => ({ agents, next: 'c', counts: { total: 60, active, costUsd: 0 } });

  it('follow the first page\'s, once each, and only those still going', () => {
    const first = page([agent('a', 'done'), agent('b', 'working')], 2);
    const merged = withOlderGoing(first, [agent('b', 'working'), agent('c', 'done'), agent('d', 'working'), agent('d', 'working', 'session'), agent('e', 'needs_input')]);
    expect(merged.agents.map(a => `${a.kind}:${a.id}`)).toEqual(['ask:a', 'ask:b', 'ask:d', 'session:d', 'ask:e']);
    expect(merged.next).toBe('c');
    expect(withOlderGoing(first, [agent('c', 'done')])).toBe(first);
  });

  it('leave out a spawn the end sweep ended with its state left working, beside an ask still working', () => {
    const first = page([agent('a', 'done')], 1);
    const gone = { ...agent('g', 'working', 'session'), endedAt: '2026-11-24T12:00:00Z' };
    const merged = withOlderGoing(first, [gone, agent('w', 'working')]);
    expect(merged.agents.map(a => `${a.kind}:${a.id}`)).toEqual(['ask:a', 'ask:w']);
  });

  it('are counted as the route counts them: an ask in flight, a spawn not ended that goes or waits on someone', () => {
    const ask = (s: string) => ({ kind: 'ask' as const, state: s as ChatAgentState, endedAt: null });
    const spawn = (s: string, endedAt: string | null = null) => ({ kind: 'session' as const, state: s as ChatAgentState, endedAt });
    expect(['queued', 'starting', 'working'].every(s => isAgentCounted(ask(s)))).toBe(true);
    expect(['done', 'failed', 'canceled'].some(s => isAgentCounted(ask(s)))).toBe(false);
    expect(['starting', 'working', 'blocked', 'needs_input'].every(s => isAgentCounted(spawn(s)))).toBe(true);
    expect(['done', 'failed'].some(s => isAgentCounted(spawn(s)))).toBe(false);
    // The end sweep stamps endedAt and leaves the state as it was.
    expect(isAgentCounted(spawn('working', '2026-11-24T12:00:00Z'))).toBe(false);
  });

  it('say their dollars to a screen reader, or that no turn is counted yet', () => {
    expect(agentCostLabel({ costUsd: null })).toBe('No turn counted yet');
    expect(agentCostLabel({ costUsd: 0.42 })).toBe('$0.42 so far');
    expect(agentCostLabel({ costUsd: null, costEstimatedUsd: 0.42 })).toBe('≈$0.42 estimated so far');
  });
});
