// Under chat-agents-panel-enabled the sidebar
// lists sessions only. An ask thread's chat and a spawned agent leave it: they
// are the parent session's agents, listed in its context card and opened in its
// side panel. The parent's card says what they're doing instead: it reads Needs
// you while one of them waits on you, and Working while one works and it doesn't.
import type { RowState, RowStateKind } from './rowState';
import { parentsAmong, type LayoutRow } from './sidebarLayout';
import type { SpawnLink } from './explorerAgents';
import type { InboxRow } from '../mobile/inbox';

export type AgentLayoutRow = LayoutRow & Partial<Pick<InboxRow, 'automationAsk' | 'keptAsSession' | 'band' | 'heldWaiting'>>;

const needsSidebarFromBand = (row: AgentLayoutRow): boolean =>
  row.band === 'attention' || row.band === 'running' || row.band === 'reviewing' || Boolean(row.heldWaiting);

export interface AgentFold<R> {
  /** The rows the sidebar lists: every row but the agents under a listed session. */
  rows: R[];
  /** Each listed row's agents that aren't listed, all the way down (an ask's own asks too), by the row's key. */
  agentsOf: Map<string, R[]>;
}

/**
 * Each listed row's agents: every row of `rows` that isn't in `listed`, under the
 * nearest ancestor that is (a session's ask's own ask goes under the ask when
 * that's listed, else under the session). A row with no listed ancestor, or in
 * a link loop, is nobody's.
 */
export function agentsUnder<R extends LayoutRow>(rows: readonly R[], links: readonly SpawnLink[], listed: ReadonlySet<string>): Map<string, R[]> {
  const parentOf = parentsAmong(rows, links);
  const agentsOf = new Map<string, R[]>();
  for (const r of rows) {
    if (listed.has(r.key)) continue;
    const seen = new Set([r.key]);
    for (let p = parentOf.get(r.key); p && !seen.has(p); p = parentOf.get(p)) {
      if (listed.has(p)) { agentsOf.set(p, [...(agentsOf.get(p) ?? []), r]); break; }
      seen.add(p);
    }
  }
  return agentsOf;
}

/**
 * `rows` without the agents whose session is listed too. An agent whose session
 * isn't among `rows` stays, except quiet asks from managed automation runs.
 * A link loop keeps its members listed. So does a row `keep`
 * says to (the open one, an ask opened from ⌘K or a link, and a pinned one),
 * under its session as before, so what's on screen or pinned is always listed.
 *
 * `all` is every row of the sidebar, when `rows` is only the ones it lists (the
 * tabs view's open tabs): whether an ask is quiet counts the agents under it in
 * `all`, so one that isn't a tab itself still keeps its parent. `needs` is the
 * keys of the rows that still need the sidebar on their own (they work, wait on
 * you or set up); a view that knows a row's state with its open chat, its box and
 * its project's setup passes keys read from that, so a stale `running` band on a
 * box that's down (Not running) folds away, and a `not_running` row whose project
 * is still setting up (Working) stays. Absent, the band is the test.
 */
export function foldAgentsOut<R extends AgentLayoutRow>(
  rows: readonly R[], links: readonly SpawnLink[], keep: (r: R) => boolean = () => false,
  all: readonly AgentLayoutRow[] = rows, needs?: ReadonlySet<string>,
): AgentFold<R> {
  const parentOf = parentsAmong(rows, links);
  // Whether a row's parent chain ends at another row (not a loop): it is somebody's agent.
  const isAgent = (k: string): boolean => {
    const seen = new Set([k]);
    let top = k;
    for (let p = parentOf.get(top); p; p = parentOf.get(top)) {
      if (seen.has(p)) return false;
      seen.add(p);
      top = p;
    }
    return top !== k;
  };
  const parents = rows.filter(r => !isAgent(r.key) || keep(r));
  const listed = new Set(parents.map(r => r.key));
  const agentsOf = agentsUnder(rows, links, listed);
  const busyUnder = agentsUnder(all, links, listed);
  const needsKeys = needs ?? new Set(all.filter(needsSidebarFromBand).map(r => r.key));
  const out = parents.filter(r => {
    if (!r.automationAsk || r.shared || r.keptAsSession || keep(r) || needsKeys.has(r.key)
      || busyUnder.get(r.key)?.some(a => needsKeys.has(a.key))) return true;
    agentsOf.delete(r.key);
    return false;
  });
  return { rows: out, agentsOf };
}

/**
 * `links` without those to an agent its owner kept as a session of its own
 * (InboxRow.keptAsSession, "Keep as a session"): with no parent, the sidebar
 * lists it as any session, at the top of its list rather than under the
 * session that started it, and folds its own agents under it. Its session no
 * longer counts it among its agents (withAgents); the session's Agents tab still
 * lists it, marked kept (GET …/chat/agents).
 */
export function withoutKept<L extends SpawnLink>(links: readonly L[], rows: ReadonlyArray<{ key: string; keptAsSession?: boolean }>): L[] {
  const kept = new Set(rows.filter(r => r.keptAsSession).map(r => r.key));
  if (!kept.size) return [...links];
  return links.filter(l => !kept.has(`${l.projectId}|${l.workstream}`));
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
/** `s` without reviewLed: the words are its agents' (or its own work's) now, not a review's. */
const notReviewLed = (s: RowState): RowState => { const c = { ...s }; delete c.reviewLed; return c; };

/** How many of a session's agents wait on you: an approval, or a question (unread). No review counts. */
export function agentsWaiting(agents: readonly RowState[]): number {
  return agents.filter(a => (a.kind === 'approval' || a.kind === 'unread') && !a.reviewLed).length;
}

/**
 * An agent's state as its session's card counts it (withAgents): its own work over its review's. A pane review can
 * lead a row's words (chatRowState: a finished one not looked at reads Needs you, even while the chat works), and
 * withAgents counts no review, so an agent that waits on you or works while its review leads still counts as that,
 * unless its box is down (`boxDown`).
 */
export function asAgent(st: RowState, row: { status: string; waitingReason?: string | null }, boxDown = false): RowState {
  // On a box that's down, its last status is stale: it neither works nor waits.
  if (!st.reviewLed || boxDown) return st;
  if (row.status === 'waiting') return { ...notReviewLed(st), kind: row.waitingReason === 'approval' ? 'approval' : 'unread' };
  if (row.status === 'working') return { ...notReviewLed(st), kind: 'working' };
  return st;
}

/**
 * A session's state on its card, given its agents' states. Its own Needs you
 * (an approval, a question), error or unread stands; else an agent that waits
 * on you (an approval, or a question: unread) makes it Needs you, and else one
 * that works makes it Working. An agent that finished, failed or isn't running
 * changes nothing: the session hears about it in its own chat. Nor does an
 * agent's review (reviewLed: a finished review is unread too, but is no agent
 * waiting on you, and a review going is no agent working; asAgent
 * counts the work under one).
 */
export function withAgents(own: RowState, agents: readonly RowState[]): RowState {
  const count = (k: RowStateKind) => agents.filter(a => a.kind === k && !a.reviewLed).length;
  if (own.kind === 'approval' || own.kind === 'error' || own.kind === 'unread') return own;
  const approvals = count('approval');
  const waiting = agentsWaiting(agents);
  if (waiting) {
    return {
      ...notReviewLed(own), kind: approvals ? 'approval' : 'unread', unseen: false,
      text: `Needs you · ${waiting} ${plural(waiting, 'agent is', 'agents are')} waiting on you`,
    };
  }
  if (own.kind === 'working') return own;
  const working = count('working');
  if (working) return { ...notReviewLed(own), kind: 'working', unseen: false, text: `Working · ${working} ${plural(working, 'agent', 'agents')}` };
  return own;
}
