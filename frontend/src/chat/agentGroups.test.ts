// @vitest-environment jsdom
// The Agents tab's status groups (agentGroups.ts): which group an agent is in, and the browser-kept order and folds.
import { beforeEach, describe, expect, it } from 'vitest';
import type { ChatAgent } from './chatAgents';
import {
  AGENT_GROUPS_KEY, DEFAULT_AGENT_GROUP_ORDER, agentGroupOf, groupChatAgents, moveAgentGroup,
  readAgentGroupPrefs, resetAgentGroupsForTests, setAgentGroupCollapsed,
} from './agentGroups';

const agent = (id: string, over: Partial<ChatAgent> = {}): ChatAgent => ({
  kind: 'ask', id, title: id, chat: null, state: 'done', model: null, provider: null,
  costUsd: null, createdAt: '2026-11-24T00:00:00Z', endedAt: '2026-11-24T00:01:00Z', ...over,
});

beforeEach(() => { localStorage.clear(); resetAgentGroupsForTests(); });

describe('agentGroupOf', () => {
  it('groups by where the agent stands, as its row\'s mark has it', () => {
    expect(agentGroupOf(agent('q', { state: 'queued', endedAt: null }))).toBe('running');
    expect(agentGroupOf(agent('s', { state: 'starting', endedAt: null }))).toBe('running');
    expect(agentGroupOf(agent('w', { state: 'working', endedAt: null }))).toBe('running');
    expect(agentGroupOf(agent('b', { state: 'blocked', endedAt: null }))).toBe('running');
    expect(agentGroupOf(agent('n', { state: 'needs_input', endedAt: null }))).toBe('running');
    expect(agentGroupOf(agent('f', { state: 'failed' }))).toBe('errored');
    expect(agentGroupOf(agent('d', { state: 'done' }))).toBe('completed');
    expect(agentGroupOf(agent('c', { state: 'canceled' }))).toBe('canceled');
  });

  it('reads one the end sweep stamped with its state still going as canceled, as its mark does', () => {
    expect(agentGroupOf(agent('e', { state: 'working', endedAt: '2026-11-24T00:02:00Z' }))).toBe('canceled');
  });
});

describe('groupChatAgents', () => {
  it('buckets every agent once, each group in the agents\' own order', () => {
    const list = [
      agent('a', { state: 'done' }),
      agent('b', { state: 'working', endedAt: null }),
      agent('c', { state: 'failed' }),
      agent('d', { state: 'done' }),
      agent('e', { state: 'canceled' }),
    ];
    const by = groupChatAgents(list);
    expect(by.running.map(a => a.id)).toEqual(['b']);
    expect(by.errored.map(a => a.id)).toEqual(['c']);
    expect(by.completed.map(a => a.id)).toEqual(['a', 'd']);
    expect(by.canceled.map(a => a.id)).toEqual(['e']);
  });
});

describe('the kept order and folds', () => {
  it('starts in the default order with every group open', () => {
    expect(readAgentGroupPrefs()).toEqual({ order: [...DEFAULT_AGENT_GROUP_ORDER], collapsed: new Set() });
  });

  it('keeps a fold across a read, and opens it again', () => {
    setAgentGroupCollapsed('completed', true);
    expect(readAgentGroupPrefs().collapsed.has('completed')).toBe(true);
    expect(JSON.parse(localStorage.getItem(AGENT_GROUPS_KEY)!)).toEqual({ order: [...DEFAULT_AGENT_GROUP_ORDER], collapsed: ['completed'] });
    setAgentGroupCollapsed('completed', false);
    expect(readAgentGroupPrefs().collapsed.size).toBe(0);
  });

  it('moves a group to another\'s place, shifting the rest', () => {
    moveAgentGroup('completed', 'running');
    expect(readAgentGroupPrefs().order).toEqual(['completed', 'running', 'errored', 'canceled']);
    moveAgentGroup('canceled', 'errored');
    expect(readAgentGroupPrefs().order).toEqual(['completed', 'running', 'canceled', 'errored']);
  });

  it('moves a group after another, so one lands last', () => {
    moveAgentGroup('running', 'errored', 'after');
    expect(readAgentGroupPrefs().order).toEqual(['errored', 'running', 'completed', 'canceled']);
    moveAgentGroup('running', 'canceled', 'after');
    expect(readAgentGroupPrefs().order).toEqual(['errored', 'completed', 'canceled', 'running']);
  });

  it('reads a write it doesn\'t understand as the default, and one missing groups as theirs', () => {
    localStorage.setItem(AGENT_GROUPS_KEY, 'not json');
    expect(readAgentGroupPrefs().order).toEqual([...DEFAULT_AGENT_GROUP_ORDER]);
    resetAgentGroupsForTests();
    localStorage.setItem(AGENT_GROUPS_KEY, JSON.stringify({ order: ['bogus', 'canceled'], collapsed: ['bogus', 'errored'] }));
    expect(readAgentGroupPrefs()).toEqual({ order: ['canceled', 'running', 'errored', 'completed'], collapsed: new Set(['errored']) });
  });
});
