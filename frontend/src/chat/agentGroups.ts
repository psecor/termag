// The Agents tab's status groups: the asks and
// sessions the tab lists, bucketed by where each stands — Running, Errored,
// Completed, Canceled — so a long list reads as a few short ones. Each group
// folds, and the groups reorder by a drag of a group's grip (or the arrow keys
// on it); both are kept for this browser. Pure but for the one small
// store, so it's tested on its own; pages/chat/AgentsTab.tsx draws them.
import { useSyncExternalStore } from 'react';
import { agentMark, type ChatAgent } from './chatAgents';

export type AgentGroupKey = 'running' | 'errored' | 'completed' | 'canceled';

export const AGENT_GROUP_LABEL: Record<AgentGroupKey, string> = {
  running: 'Running', errored: 'Errored', completed: 'Completed', canceled: 'Canceled',
};

/** The order the groups list in until the person moves them. */
export const DEFAULT_AGENT_GROUP_ORDER: readonly AgentGroupKey[] = ['running', 'errored', 'completed', 'canceled'];

/**
 * An agent's group, as its row's mark has it (chatAgents.ts agentMark): 'stopped' — canceled, or ended by the end
 * sweep with its state still saying it goes — reads Canceled.
 */
export function agentGroupOf(a: Pick<ChatAgent, 'state'> & Partial<Pick<ChatAgent, 'endedAt'>>): AgentGroupKey {
  const mark = agentMark(a.state, a.endedAt ?? null);
  if (mark === 'done') return 'completed';
  if (mark === 'failed') return 'errored';
  if (mark === 'stopped') return 'canceled';
  return 'running';
}

/** `agents` by group, each group in the agents' own (newest-first) order. */
export function groupChatAgents(agents: readonly ChatAgent[]): Record<AgentGroupKey, ChatAgent[]> {
  const by: Record<AgentGroupKey, ChatAgent[]> = { running: [], errored: [], completed: [], canceled: [] };
  for (const a of agents) by[agentGroupOf(a)].push(a);
  return by;
}

export interface AgentGroupPrefs {
  /** Every group, in the person's order; one they never moved keeps its default place. */
  order: AgentGroupKey[];
  /** The folded groups. */
  collapsed: ReadonlySet<AgentGroupKey>;
}

export const AGENT_GROUPS_KEY = 'termag.chat.agentGroups';

const storage = () => (typeof localStorage === 'undefined' ? null : localStorage);

const DEFAULT_PREFS: AgentGroupPrefs = { order: [...DEFAULT_AGENT_GROUP_ORDER], collapsed: new Set() };

let prefs: AgentGroupPrefs | null = null;
const listeners = new Set<() => void>();

const isGroupKey = (x: unknown): x is AgentGroupKey => (DEFAULT_AGENT_GROUP_ORDER as readonly unknown[]).includes(x);

function parse(raw: string | null): AgentGroupPrefs {
  if (!raw) return DEFAULT_PREFS;
  try {
    const v: unknown = JSON.parse(raw);
    if (typeof v !== 'object' || v === null) return DEFAULT_PREFS;
    const saved = (Array.isArray((v as { order?: unknown }).order) ? (v as { order: unknown[] }).order : []).filter(isGroupKey);
    // The saved order, then any group it doesn't name (one added since it was written), in the default order.
    const order = [...saved, ...DEFAULT_AGENT_GROUP_ORDER.filter(k => !saved.includes(k))];
    const c = (v as { collapsed?: unknown }).collapsed;
    const collapsed = new Set<AgentGroupKey>((Array.isArray(c) ? c : []).filter(isGroupKey));
    return { order, collapsed };
  } catch {
    return DEFAULT_PREFS;
  }
}

/** The groups' order and folds, as they were last written (module-cached, so the hook's snapshot holds). */
export function readAgentGroupPrefs(): AgentGroupPrefs {
  if (prefs === null) {
    try { prefs = parse(storage()?.getItem(AGENT_GROUPS_KEY) ?? null); } catch { prefs = DEFAULT_PREFS; }
  }
  return prefs;
}

function write(next: AgentGroupPrefs): void {
  prefs = next;
  try { storage()?.setItem(AGENT_GROUPS_KEY, JSON.stringify({ order: next.order, collapsed: [...next.collapsed] })); } catch { /* private mode: this page only */ }
  for (const l of listeners) l();
}

/** Fold a group, or open it again; kept for this browser. */
export function setAgentGroupCollapsed(key: AgentGroupKey, fold: boolean): void {
  const p = readAgentGroupPrefs();
  if (p.collapsed.has(key) === fold) return;
  const collapsed = new Set(p.collapsed);
  if (fold) collapsed.add(key); else collapsed.delete(key);
  write({ ...p, collapsed });
}

/**
 * Move `key` to just before or after `target`, shifting the rest: a drop on a target's top or bottom half, and the
 * grip's arrow keys, which the tab aims at the next group it shows (an empty one is not there to drop on).
 */
export function moveAgentGroup(key: AgentGroupKey, target: AgentGroupKey, place: 'before' | 'after' = 'before'): void {
  const p = readAgentGroupPrefs();
  if (key === target) return;
  const order = p.order.filter(k => k !== key);
  order.splice(order.indexOf(target) + (place === 'after' ? 1 : 0), 0, key);
  write({ ...p, order });
}

export function useAgentGroupPrefs(): AgentGroupPrefs {
  return useSyncExternalStore(cb => { listeners.add(cb); return () => { listeners.delete(cb); }; }, readAgentGroupPrefs, () => DEFAULT_PREFS);
}

/** For tests: forget what was read and written. */
export function resetAgentGroupsForTests(): void { prefs = null; listeners.clear(); }
