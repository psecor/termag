// A session's agents, as GET …/chat/agents says they stand (
// behind chat-agents-panel-enabled): the asks it sent and the sessions
// it spawned, newest first, each with its dollars. The sidebar no longer lists
// them (agentsOutOfSidebar.ts), so the context card does, beside the chat's
// subagents (which show tokens: they run inside its own session's turns).
// Pure, for the tests; useChatAgents.ts reads.
import { formatCost } from './sdkChat';
import type { SubagentStatus } from './subagents';

export type ChatAgentState = 'queued' | 'starting' | 'working' | 'done' | 'blocked' | 'needs_input' | 'failed' | 'canceled';

export interface ChatAgent {
  kind: 'ask' | 'session';
  id: string;
  title: string | null;
  chat: { projectId: string; workstream: string } | null;
  state: ChatAgentState;
  model: string | null;
  provider: string | null;
  costUsd: number | null;
  /** Beside costUsd: what its engine-unpriced turns (a Fireworks Auto chat's) are estimated to have cost. Never summed into costUsd; always shown labeled ≈. Absent from an older backend. */
  costEstimatedUsd?: number | null;
  /** Its owner kept it as a session of its own ("Keep as a session"): the sidebar lists it; false from an older backend. */
  kept?: boolean;
  /** Whether Keep as a session can take it: false for an archived chat, or one in an archived project; absent from an older backend. */
  keepable?: boolean;
  createdAt: string;
  endedAt: string | null;
}

export interface ChatAgentsPage {
  agents: ChatAgent[];
  next: string | null;
  counts: { total: number; active: number; costUsd: number; costEstimatedUsd?: number };
}

/** How many ended agents the card keeps, newest, beside every one still going. */
export const CARD_ENDED_KEPT = 8;

const GOING = new Set<ChatAgentState>(['queued', 'starting', 'working', 'blocked', 'needs_input']);

/**
 * Still going: it may yet do something, or waits on someone to, and hasn't ended. A spawn's end sweep (backend
 * services/agentSpawnSweep.ts) stamps endedAt and leaves its state as it was, so one ended can still say working.
 */
export function isAgentGoing(a: Pick<ChatAgent, 'state'> & Partial<Pick<ChatAgent, 'endedAt'>>): boolean {
  return GOING.has(a.state) && !a.endedAt;
}

/** Ended with its state still saying it goes: the end sweep found its session gone. */
function endedMidway(state: ChatAgentState, endedAt: string | null | undefined): boolean {
  return !!endedAt && GOING.has(state);
}

const ASK_COUNTED = new Set<ChatAgentState>(['queued', 'starting', 'working']);

/**
 * One the route's counts.active counts (backend services/chatAgents.ts): an ask with a message in flight, and a
 * spawn not ended that is starting, running or waiting on someone (blocked, needs_input).
 */
export function isAgentCounted(a: Pick<ChatAgent, 'kind' | 'state' | 'endedAt'>): boolean {
  return a.kind === 'session' ? GOING.has(a.state) && !a.endedAt : ASK_COUNTED.has(a.state);
}

/**
 * The first page, with the agents still going from the pages read past it (`later`, oldest last) after its own,
 * once each: the route pages newest first, so one still going behind many newer ones isn't on the first page.
 */
export function withOlderGoing(first: ChatAgentsPage, later: readonly ChatAgent[]): ChatAgentsPage {
  const seen = new Set(first.agents.map(a => `${a.kind}:${a.id}`));
  const going = later.filter(a => isAgentGoing(a) && !seen.has(`${a.kind}:${a.id}`) && seen.add(`${a.kind}:${a.id}`));
  return going.length ? { ...first, agents: [...first.agents, ...going] } : first;
}

/** The agents the card shows (newest first): every one still going, and the newest CARD_ENDED_KEPT of the rest. */
export function cardAgents(list: readonly ChatAgent[], kept = CARD_ENDED_KEPT): ChatAgent[] {
  let ended = 0;
  return list.filter(a => isAgentGoing(a) || ended++ < kept);
}

export const AGENT_STATE_WORD: Record<ChatAgentState, string> = {
  queued: 'Queued', starting: 'Starting', working: 'Working', done: 'Finished',
  blocked: 'Blocked', needs_input: 'Needs you', failed: 'Failed', canceled: 'Canceled',
};

/** Its mark: a ring while it goes, as a subagent's; stopped once it ended with its state still going. */
export function agentMark(state: ChatAgentState, endedAt: string | null = null): SubagentStatus {
  if (state === 'done') return 'done';
  if (state === 'failed') return 'failed';
  if (state === 'canceled' || endedMidway(state, endedAt)) return 'stopped';
  return 'running';
}

/** Its name on the card: its title, else what it is. */
export function agentName(a: Pick<ChatAgent, 'kind' | 'title'>): string {
  return a.title?.trim() || (a.kind === 'ask' ? 'Untitled ask' : 'Untitled session');
}

/** Under its name: "Ask · Working", "Session · Needs you", "Session · Ended" (ended with its state still going), with " · In the sidebar" once kept. */
export function agentSub(a: Pick<ChatAgent, 'kind' | 'state'> & Partial<Pick<ChatAgent, 'endedAt' | 'kept'>>): string {
  return `${a.kind === 'ask' ? 'Ask' : 'Session'} · ${endedMidway(a.state, a.endedAt) ? 'Ended' : AGENT_STATE_WORD[a.state]}${a.kept ? ' · In the sidebar' : ''}`;
}

/** Its dollars, "$0.42" — or "≈$0.10 est" when all it has is the engine-unpriced turns' token-priced estimate (a Fireworks Auto chat's), or "—" before its first counted turn. */
export function agentCost(agent: Pick<ChatAgent, 'costUsd' | 'costEstimatedUsd'>): string {
  if (agent.costUsd != null) return formatCost(agent.costUsd);
  return agent.costEstimatedUsd != null && agent.costEstimatedUsd > 0 ? `≈${formatCost(agent.costEstimatedUsd)} est` : '—';
}

/** Its dollars as its row's accessible name says them: "$0.42 so far", "≈$0.10 estimated so far", or that no turn is counted yet. */
export function agentCostLabel(agent: Pick<ChatAgent, 'costUsd' | 'costEstimatedUsd'>): string {
  if (agent.costUsd != null) return `${formatCost(agent.costUsd)} so far`;
  return agent.costEstimatedUsd != null && agent.costEstimatedUsd > 0 ? `≈${formatCost(agent.costEstimatedUsd)} estimated so far` : 'No turn counted yet';
}

/** The card heading's aside: "2 working · $1.75 · 12 in all" (each part only when it says something). */
export function agentsSummary(counts: ChatAgentsPage['counts'], shown: number): string {
  return [
    counts.active ? `${counts.active} going` : null,
    counts.costUsd > 0 ? formatCost(counts.costUsd) : counts.costEstimatedUsd != null && counts.costEstimatedUsd > 0 ? `≈${formatCost(counts.costEstimatedUsd)} est` : null,
    counts.total > shown ? `${counts.total} in all` : null,
  ].filter(Boolean).join(' · ');
}
